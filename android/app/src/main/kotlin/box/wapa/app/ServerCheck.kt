package box.wapa.app

import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.net.UnknownHostException
import javax.net.ssl.SSLException

/**
 * Whether an address answers like wapa-box: over HTTPS, with a certificate the system trusts,
 * and with wapa-box's web app manifest (web/manifest.webmanifest, which names it "wapa-box").
 * nginx answers any unknown path with the app's page, so only the manifest itself can say yes.
 * Uses java.net only, so the parts that judge an answer run in the unit tests.
 */
object ServerCheck {

    sealed interface Result {
        /** It's wapa-box. */
        data object Ok : Result

        /** The name doesn't resolve. */
        data object NoName : Result

        /** Nothing answered (refused, timed out, no network). */
        data object NoAnswer : Result

        /** The certificate isn't valid for the name, or isn't trusted. */
        data object Certificate : Result

        /** It sends visitors somewhere else. */
        data class Redirect(val to: String) : Result

        /** It answered with an error. */
        data class Status(val code: Int) : Result

        /** Something answered, but not wapa-box. */
        data object NotWapaBox : Result
    }

    private const val TIMEOUT_MS = 10_000
    private const val MAX_BODY = 64 * 1024

    /** Asks the server. Blocks, so call it off the main thread. */
    fun check(server: Server): Result {
        val conn = try {
            URL(server.manifestUrl).openConnection() as HttpURLConnection
        } catch (e: IOException) {
            return failure(e)
        }
        return try {
            conn.instanceFollowRedirects = false
            conn.connectTimeout = TIMEOUT_MS
            conn.readTimeout = TIMEOUT_MS
            conn.useCaches = false
            conn.setRequestProperty("Accept", "application/manifest+json, application/json;q=0.9, */*;q=0.1")
            val code = conn.responseCode
            val body = if (code == 200) conn.inputStream.use { readAtMost(it, MAX_BODY) } else null
            judge(code, conn.getHeaderField("Location"), body)
        } catch (e: IOException) {
            failure(e)
        } finally {
            conn.disconnect()
        }
    }

    /** What an answer means: its status, where a redirect points, and the body of a 200. */
    fun judge(code: Int, location: String?, body: String?): Result = when (code) {
        200 -> if (body != null && looksLikeWapaBox(body)) Result.Ok else Result.NotWapaBox
        in 300..399 -> Result.Redirect(location.orEmpty())
        404, 410 -> Result.NotWapaBox
        else -> Result.Status(code)
    }

    /** What a failed connection means. */
    fun failure(e: IOException): Result = when (e) {
        is UnknownHostException -> Result.NoName
        is SSLException -> Result.Certificate   // includes a name mismatch and an untrusted issuer
        else -> Result.NoAnswer
    }

    /** Whether a manifest is wapa-box's: a JSON object whose "name" is "wapa-box". */
    fun looksLikeWapaBox(body: String): Boolean =
        body.trimStart().startsWith("{") && NAME.containsMatchIn(body)

    private val NAME = Regex("\"name\"\\s*:\\s*\"wapa-box\"")

    private fun readAtMost(input: InputStream, limit: Int): String {
        val buf = ByteArray(limit)
        var n = 0
        while (n < limit) {
            val read = input.read(buf, n, limit - n)
            if (read < 0) break
            n += read
        }
        return String(buf, 0, n, Charsets.UTF_8)
    }
}
