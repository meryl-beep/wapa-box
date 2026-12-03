package box.wapa.app

import java.util.Locale

/**
 * A wapa-box server: always HTTPS, named by its host and port alone. The app shows this
 * server's pages and nothing else; links anywhere else open in the system's browser.
 * Plain Kotlin with no Android classes, so the unit tests run it as it is.
 */
data class Server(val host: String, val port: Int = 443) {

    /** The origin as browsers write it: https://host, with the port only when it isn't 443. */
    val origin: String get() = if (port == 443) "https://$host" else "https://$host:$port"

    /** The address as people write it: the name, and the port when it isn't 443. */
    val name: String get() = origin.removePrefix("https://")

    /** The file the address check asks for: the web app manifest (web/manifest.webmanifest). */
    val manifestUrl: String get() = "$origin/manifest.webmanifest"

    /** Where the app opens: the front page, in TV mode on a TV (?tv, read by web/js/theme.js). */
    fun startUrl(tv: Boolean): String = if (tv) "$origin/?tv" else "$origin/"

    /**
     * Whether a URL is one of this server's pages: https, this host, this port. Only the scheme
     * and the part up to the first / ? or # are read, so odd characters further on can't make it
     * fail. An address carrying a user name (https://name@host/) never counts.
     */
    fun owns(url: String): Boolean {
        val authority = authorityOf(url) ?: return false
        val (h, p) = hostAndPort(authority) ?: return false
        return h == host && p == port
    }

    /**
     * Where a link opens. This server's pages stay in the app, and so do an empty page (a game
     * frame is emptied with about:blank) and a file the page made itself (blob:https://host/…).
     * Other web, mail and phone links go to the app that handles them, the browser for the web.
     * Anything else (file:, javascript:, intent:, data:) opens nowhere.
     */
    fun opens(url: String): Opens = when {
        owns(url) -> Opens.APP
        url == "about:blank" || url == "about:srcdoc" -> Opens.APP
        url.regionMatches(0, "blob:", 0, 5, ignoreCase = true) && owns(url.substring(5)) -> Opens.APP
        schemeOf(url) in OUTSIDE -> Opens.OUTSIDE
        else -> Opens.NOWHERE
    }

    companion object {
        /**
         * Reads an address as someone types it: wapa.example.com, https://wapa.example.com/,
         * wapa.example.com:8443. A pasted address with a query or # part (?tv, #/settings) is
         * fine; those are dropped. http:// is refused (the app talks HTTPS only), and so is a
         * folder after the name, since wapa-box is at the top of its name.
         */
        fun parse(typed: String): Parsed {
            val text = typed.trim()
            if (text.isEmpty()) return Parsed.Bad(Problem.EMPTY)
            if (text.any { it.isWhitespace() || it.isISOControl() }) return Parsed.Bad(Problem.NOT_AN_ADDRESS)
            val rest = when (val at = text.indexOf("://")) {
                -1 -> text
                else -> when (text.substring(0, at).lowercase(Locale.ROOT)) {
                    "https" -> text.substring(at + 3)
                    "http" -> return Parsed.Bad(Problem.NOT_HTTPS)
                    else -> return Parsed.Bad(Problem.NOT_AN_ADDRESS)
                }
            }
            val end = authorityEnd(rest)
            val authority = rest.substring(0, end)
            if ('@' in authority) return Parsed.Bad(Problem.HAS_SIGN_IN)
            val path = rest.substring(end).substringBefore('?').substringBefore('#')
            if (path != "" && path != "/") return Parsed.Bad(Problem.HAS_PATH)
            val (host, port) = hostAndPort(authority) ?: return Parsed.Bad(Problem.NOT_AN_ADDRESS)
            return Parsed.Ok(Server(host, port))
        }

        /** A saved origin back to a server, or null if it isn't one. */
        fun fromOrigin(origin: String): Server? = (parse(origin) as? Parsed.Ok)?.server

        // A host name: letters, digits and hyphens in dot-separated labels (punycode for other
        // scripts), or an IPv6 address in brackets.
        private val HOSTNAME = Regex("""(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*""")
        private val IPV6 = Regex("""\[[0-9a-f:.]+]""")
        private val SCHEME = Regex("""[a-z][a-z0-9+.-]*""")
        private val OUTSIDE = setOf("https", "http", "mailto", "tel")

        /** A URL's scheme in lowercase (https, mailto), or null if it doesn't start with one. */
        internal fun schemeOf(url: String): String? {
            val colon = url.indexOf(':')
            if (colon <= 0) return null
            val scheme = url.substring(0, colon).lowercase(Locale.ROOT)
            return if (SCHEME.matches(scheme)) scheme else null
        }

        /** Where the host part ends: the first / ? # or \ (browsers read \ as /). */
        private fun authorityEnd(rest: String): Int =
            rest.indexOfAny(charArrayOf('/', '?', '#', '\\')).let { if (it < 0) rest.length else it }

        /** The host part of an https:// URL, or null for any other kind of URL. */
        internal fun authorityOf(url: String): String? {
            val prefix = "https://"
            if (!url.regionMatches(0, prefix, 0, prefix.length, ignoreCase = true)) return null
            val rest = url.substring(prefix.length)
            return rest.substring(0, authorityEnd(rest))
        }

        /** "host", "host:port" or "[v6]:port" to a lowercase host and a port (443 if none). */
        internal fun hostAndPort(authority: String): Pair<String, Int>? {
            if (authority.isEmpty() || '@' in authority) return null
            val lower = authority.lowercase(Locale.ROOT)
            val host: String
            val portText: String
            if (lower.startsWith("[")) {
                val close = lower.indexOf(']')
                if (close < 0) return null
                host = lower.substring(0, close + 1)
                val tail = lower.substring(close + 1)
                portText = when {
                    tail.isEmpty() -> ""
                    tail.startsWith(":") -> tail.substring(1)
                    else -> return null
                }
                if (!IPV6.matches(host)) return null
            } else {
                val parts = lower.split(':')
                if (parts.size > 2) return null
                host = parts[0]
                portText = parts.getOrElse(1) { "" }
                if (!HOSTNAME.matches(host)) return null
            }
            val port = when {
                portText.isEmpty() -> 443
                portText.length > 5 || !portText.all { it in '0'..'9' } -> return null
                else -> portText.toInt()
            }
            return if (port in 1..65535) host to port else null
        }
    }
}

/** What reading a typed address gave. */
sealed interface Parsed {
    data class Ok(val server: Server) : Parsed
    data class Bad(val problem: Problem) : Parsed
}

/** Where a link opens: see [Server.opens]. */
enum class Opens {
    /** In the app. */
    APP,

    /** In another app: the browser, mail, the phone. */
    OUTSIDE,

    /** Nowhere: the app refuses it. */
    NOWHERE,
}

/** Why a typed address can't be used. */
enum class Problem {
    /** Nothing typed. */
    EMPTY,

    /** http://: the app uses HTTPS only. */
    NOT_HTTPS,

    /** Not a host name, or another kind of link altogether. */
    NOT_AN_ADDRESS,

    /** A folder after the name. */
    HAS_PATH,

    /** A user name or password in the address. */
    HAS_SIGN_IN,
}
