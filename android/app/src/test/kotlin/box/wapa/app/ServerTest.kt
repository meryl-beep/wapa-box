package box.wapa.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Reading a typed address (Server.parse) and the rule for what stays in the app (owns, opens). */
class ServerTest {

    private fun ok(typed: String): Server {
        val parsed = Server.parse(typed)
        assertTrue("$typed should be an address, got $parsed", parsed is Parsed.Ok)
        return (parsed as Parsed.Ok).server
    }

    private fun bad(typed: String): Problem {
        val parsed = Server.parse(typed)
        assertTrue("$typed should be refused, got $parsed", parsed is Parsed.Bad)
        return (parsed as Parsed.Bad).problem
    }

    private val box = Server("wapa.example.com")
    private val boxOn8443 = Server("wapa.example.com", 8443)

    // Typed addresses

    @Test fun aNameAlone() = assertEquals(box, ok("wapa.example.com"))

    @Test fun withHttpsAndASlash() = assertEquals(box, ok("https://wapa.example.com/"))

    @Test fun spacesAroundAreDropped() = assertEquals(box, ok("  wapa.example.com \n"))

    @Test fun capitalsDontMatter() = assertEquals(box, ok("HTTPS://Wapa.Example.COM"))

    @Test fun aPort() = assertEquals(boxOn8443, ok("wapa.example.com:8443"))

    @Test fun port443IsTheSameServer() = assertEquals(box, ok("https://wapa.example.com:443/"))

    // An empty port is the usual one, as browsers read it.
    @Test fun anEmptyPort() = assertEquals(box, ok("wapa.example.com:"))

    @Test fun aPastedAddressKeepsOnlyTheServer() {
        assertEquals(box, ok("https://wapa.example.com/?tv"))
        assertEquals(box, ok("https://wapa.example.com/#/settings"))
        assertEquals(box, ok("wapa.example.com#/movies"))
    }

    @Test fun oneLabelAndAnAddress() {
        assertEquals(Server("wapa-box"), ok("wapa-box"))
        assertEquals(Server("192.168.1.20"), ok("192.168.1.20"))
        assertEquals(Server("[fd00::20]"), ok("https://[FD00::20]/"))
        assertEquals(Server("[fd00::20]", 8443), ok("[fd00::20]:8443"))
    }

    @Test fun punycodeNames() = assertEquals(Server("xn--wapa-9ra.example"), ok("xn--wapa-9ra.example"))

    @Test fun nothingTyped() {
        assertEquals(Problem.EMPTY, bad(""))
        assertEquals(Problem.EMPTY, bad("   "))
    }

    @Test fun httpIsRefused() {
        assertEquals(Problem.NOT_HTTPS, bad("http://wapa.example.com"))
        assertEquals(Problem.NOT_HTTPS, bad("HTTP://wapa.example.com/"))
    }

    @Test fun otherKindsOfLinkAreRefused() {
        assertEquals(Problem.NOT_AN_ADDRESS, bad("ftp://wapa.example.com"))
        assertEquals(Problem.NOT_AN_ADDRESS, bad("file:///sdcard/x.html"))
        assertEquals(Problem.NOT_AN_ADDRESS, bad("javascript:alert(1)"))
        assertEquals(Problem.NOT_AN_ADDRESS, bad("intent://x#Intent;end"))
    }

    @Test fun notANameIsRefused() {
        assertEquals(Problem.NOT_AN_ADDRESS, bad("wapa example.com"))
        assertEquals(Problem.NOT_AN_ADDRESS, bad("wapa_box.example.com"))
        assertEquals(Problem.NOT_AN_ADDRESS, bad("-wapa.example.com"))
        assertEquals(Problem.NOT_AN_ADDRESS, bad("wapa..example.com"))
        assertEquals(Problem.NOT_AN_ADDRESS, bad("wapa.example.com."))
        assertEquals(Problem.NOT_AN_ADDRESS, bad("https://"))
        assertEquals(Problem.NOT_AN_ADDRESS, bad("https:///"))
        assertEquals(Problem.NOT_AN_ADDRESS, bad("wäpa.example.com"))
        assertEquals(Problem.NOT_AN_ADDRESS, bad("a".repeat(64) + ".example.com"))
        assertEquals(Problem.NOT_AN_ADDRESS, bad("wapa.example.com\u0000"))
    }

    @Test fun badPortsAreRefused() {
        assertEquals(Problem.NOT_AN_ADDRESS, bad("wapa.example.com:0"))
        assertEquals(Problem.NOT_AN_ADDRESS, bad("wapa.example.com:65536"))
        assertEquals(Problem.NOT_AN_ADDRESS, bad("wapa.example.com:https"))
        assertEquals(Problem.NOT_AN_ADDRESS, bad("wapa.example.com:-1"))
        assertEquals(Problem.NOT_AN_ADDRESS, bad("wapa.example.com:443:443"))
        assertEquals(Problem.NOT_AN_ADDRESS, bad("[fd00::20"))
        assertEquals(Problem.NOT_AN_ADDRESS, bad("[fd00::20]x"))
    }

    @Test fun aFolderIsRefused() {
        assertEquals(Problem.HAS_PATH, bad("wapa.example.com/wapa"))
        assertEquals(Problem.HAS_PATH, bad("https://wapa.example.com/index.html"))
        assertEquals(Problem.HAS_PATH, bad("https://wapa.example.com//"))
        assertEquals(Problem.HAS_PATH, bad("https://wapa.example.com\\evil"))
    }

    @Test fun aUserNameIsRefused() {
        assertEquals(Problem.HAS_SIGN_IN, bad("me@wapa.example.com"))
        assertEquals(Problem.HAS_SIGN_IN, bad("https://me:secret@wapa.example.com/"))
        assertEquals(Problem.HAS_SIGN_IN, bad("https://wapa.example.com@evil.example/"))
    }

    // The addresses the app makes

    @Test fun originsAndNames() {
        assertEquals("https://wapa.example.com", box.origin)
        assertEquals("wapa.example.com", box.name)
        assertEquals("https://wapa.example.com:8443", boxOn8443.origin)
        assertEquals("wapa.example.com:8443", boxOn8443.name)
        assertEquals("https://wapa.example.com/manifest.webmanifest", box.manifestUrl)
    }

    @Test fun startOpensTvModeOnATv() {
        assertEquals("https://wapa.example.com/?tv", box.startUrl(tv = true))
        assertEquals("https://wapa.example.com/", box.startUrl(tv = false))
        assertEquals("https://wapa.example.com:8443/?tv", boxOn8443.startUrl(tv = true))
    }

    @Test fun aSavedOriginComesBack() {
        assertEquals(box, Server.fromOrigin(box.origin))
        assertEquals(boxOn8443, Server.fromOrigin(boxOn8443.origin))
        assertNull(Server.fromOrigin("http://wapa.example.com"))
        assertNull(Server.fromOrigin("rubbish here"))
    }

    // What stays in the app

    @Test fun theServersPagesAreItsOwn() {
        assertTrue(box.owns("https://wapa.example.com"))
        assertTrue(box.owns("https://wapa.example.com/"))
        assertTrue(box.owns("https://wapa.example.com/?tv#/movies"))
        assertTrue(box.owns("https://WAPA.example.com/games/play.html?x=1"))
        assertTrue(box.owns("HTTPS://wapa.example.com:443/"))
        assertTrue(box.owns("https://wapa.example.com#/settings"))
        assertTrue(box.owns("https://wapa.example.com?tv"))
        assertTrue(boxOn8443.owns("https://wapa.example.com:8443/"))
        assertTrue(box.owns("https://wapa.example.com:/"))                 // an empty port is 443
    }

    @Test fun otherPlacesAreNot() {
        assertFalse(box.owns("http://wapa.example.com/"))                 // not HTTPS
        assertFalse(box.owns("https://wapa.example.com:8443/"))           // another port
        assertFalse(boxOn8443.owns("https://wapa.example.com/"))
        assertFalse(box.owns("https://example.com/"))                     // the parent name
        assertFalse(box.owns("https://jellyfin.wapa.example.com/"))       // a name under it
        assertFalse(box.owns("https://wapa.example.com.evil.example/"))   // a name that starts the same
        assertFalse(box.owns("https://evilwapa.example.com/"))
        assertFalse(box.owns("https://wapa.example.com@evil.example/"))   // a user name, then another host
        assertFalse(box.owns("https://evil.example/https://wapa.example.com/"))
        assertFalse(box.owns("https://evil.example/?https://wapa.example.com"))
        assertFalse(box.owns("https://evil.example#https://wapa.example.com"))
        assertFalse(box.owns("javascript:location='https://wapa.example.com/'"))
        assertFalse(box.owns("file:///android_asset/x.html"))
        assertFalse(box.owns("https://"))
        assertFalse(box.owns(""))
        assertFalse(box.owns("wapa.example.com"))
        assertFalse(box.owns("//wapa.example.com/"))
        assertFalse(box.owns("https://wapa.example.com:99999/"))
    }

    @Test fun aBackslashEndsTheName() {
        // Browsers read \ as / in web addresses, so this is wapa.example.com's page "/@evil.example".
        assertTrue(box.owns("https://wapa.example.com\\@evil.example/"))
        // And this one is evil.example's.
        assertFalse(box.owns("https://evil.example\\@wapa.example.com/"))
    }

    @Test fun whereLinksOpen() {
        assertEquals(Opens.APP, box.opens("https://wapa.example.com/#/movies"))
        assertEquals(Opens.APP, box.opens("about:blank"))
        assertEquals(Opens.APP, box.opens("blob:https://wapa.example.com/0f6c1f9e-1111-4c2b-9d4e-2a7f3c8b9d10"))
        assertEquals(Opens.NOWHERE, box.opens("blob:https://evil.example/0f6c1f9e"))
        assertEquals(Opens.OUTSIDE, box.opens("https://archlinux.org/news/"))
        assertEquals(Opens.OUTSIDE, box.opens("http://wapa.example.com/"))
        assertEquals(Opens.OUTSIDE, box.opens("https://wapa.example.com:8443/"))
        assertEquals(Opens.OUTSIDE, box.opens("mailto:someone@example.com"))
        assertEquals(Opens.OUTSIDE, box.opens("tel:+15555550100"))
        assertEquals(Opens.NOWHERE, box.opens("javascript:alert(1)"))
        assertEquals(Opens.NOWHERE, box.opens("file:///sdcard/Download/x.html"))
        assertEquals(Opens.NOWHERE, box.opens("content://downloads/1"))
        assertEquals(Opens.NOWHERE, box.opens("intent://scan/#Intent;scheme=zxing;end"))
        assertEquals(Opens.NOWHERE, box.opens("data:text/html,<p>hi</p>"))
        assertEquals(Opens.NOWHERE, box.opens("about:config"))
        assertEquals(Opens.NOWHERE, box.opens("no scheme here"))
        assertEquals(Opens.NOWHERE, box.opens(""))
    }

    @Test fun schemes() {
        assertEquals("https", Server.schemeOf("HTTPS://x"))
        assertEquals("mailto", Server.schemeOf("mailto:a@b"))
        assertNull(Server.schemeOf(":x"))
        assertNull(Server.schemeOf("1x:y"))
        assertNull(Server.schemeOf("nothing"))
    }
}
