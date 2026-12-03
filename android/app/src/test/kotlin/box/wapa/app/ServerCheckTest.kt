package box.wapa.app

import java.io.IOException
import java.net.ConnectException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import javax.net.ssl.SSLHandshakeException
import javax.net.ssl.SSLPeerUnverifiedException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Whether an answer is wapa-box's (ServerCheck.judge, failure, looksLikeWapaBox). No network. */
class ServerCheckTest {

    // web/manifest.webmanifest, as the server sends it (shortened).
    private val manifest = """
        {
          "name": "wapa-box",
          "short_name": "wapa-box",
          "start_url": "./",
          "display": "standalone",
          "background_color": "#070505",
          "icons": [{ "src": "icons/icon.svg", "sizes": "any", "type": "image/svg+xml" }]
        }
    """.trimIndent()

    @Test fun wapaBoxsManifestIsOk() {
        assertEquals(ServerCheck.Result.Ok, ServerCheck.judge(200, null, manifest))
        assertEquals(ServerCheck.Result.Ok, ServerCheck.judge(200, null, "{\"name\":\"wapa-box\"}"))
        assertEquals(ServerCheck.Result.Ok, ServerCheck.judge(200, null, "\n  { \"name\" :  \"wapa-box\" }"))
    }

    @Test fun anotherSitesAnswerIsNot() {
        // nginx answers any unknown path with the app's page: HTML is never a yes.
        assertEquals(ServerCheck.Result.NotWapaBox, ServerCheck.judge(200, null, "<!doctype html><title>wapa-box</title>"))
        assertEquals(ServerCheck.Result.NotWapaBox, ServerCheck.judge(200, null, "{\"name\":\"Jellyfin\"}"))
        assertEquals(ServerCheck.Result.NotWapaBox, ServerCheck.judge(200, null, "{\"name\":\"wapa-box-old\"}"))
        assertEquals(ServerCheck.Result.NotWapaBox, ServerCheck.judge(200, null, "{\"short_name\":\"x\",\"description\":\"name: wapa-box\"}"))
        assertEquals(ServerCheck.Result.NotWapaBox, ServerCheck.judge(200, null, ""))
        assertEquals(ServerCheck.Result.NotWapaBox, ServerCheck.judge(200, null, null))
        assertEquals(ServerCheck.Result.NotWapaBox, ServerCheck.judge(404, null, null))
        assertEquals(ServerCheck.Result.NotWapaBox, ServerCheck.judge(410, null, null))
    }

    @Test fun redirectsSayWhere() {
        assertEquals(ServerCheck.Result.Redirect("https://other.example/"), ServerCheck.judge(301, "https://other.example/", null))
        assertEquals(ServerCheck.Result.Redirect("https://other.example/login"), ServerCheck.judge(302, "https://other.example/login", null))
        assertEquals(ServerCheck.Result.Redirect(""), ServerCheck.judge(308, null, null))
    }

    @Test fun errorsSayTheirNumber() {
        assertEquals(ServerCheck.Result.Status(502), ServerCheck.judge(502, null, null))
        assertEquals(ServerCheck.Result.Status(403), ServerCheck.judge(403, null, null))
        assertEquals(ServerCheck.Result.Status(204), ServerCheck.judge(204, null, null))
    }

    @Test fun failedConnections() {
        assertEquals(ServerCheck.Result.NoName, ServerCheck.failure(UnknownHostException("wapa.example.com")))
        assertEquals(ServerCheck.Result.Certificate, ServerCheck.failure(SSLHandshakeException("not trusted")))
        assertEquals(ServerCheck.Result.Certificate, ServerCheck.failure(SSLPeerUnverifiedException("wrong name")))
        assertEquals(ServerCheck.Result.NoAnswer, ServerCheck.failure(ConnectException("refused")))
        assertEquals(ServerCheck.Result.NoAnswer, ServerCheck.failure(SocketTimeoutException("timed out")))
        assertEquals(ServerCheck.Result.NoAnswer, ServerCheck.failure(IOException("other")))
    }

    @Test fun theNameMustBeExact() {
        assertTrue(ServerCheck.looksLikeWapaBox(manifest))
        assertFalse(ServerCheck.looksLikeWapaBox("[{\"name\":\"wapa-box\"}]"))
        assertFalse(ServerCheck.looksLikeWapaBox("{\"name\":\"Wapa-Box\"}"))
        assertFalse(ServerCheck.looksLikeWapaBox("{\"name\":\"wapa-box2\"}"))
    }
}
