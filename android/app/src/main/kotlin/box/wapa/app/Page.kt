package box.wapa.app

/**
 * The few things the app asks the page, as scripts for WebView.evaluateJavascript. The app has
 * no JavaScript interface: the page can't call into the app, the app only asks and reads the
 * answer.
 */
object Page {

    /**
     * Back for what's open on the page, through the site's own backInPage() (web/js/remote.js):
     * it stops typing in a text box, closes a dialog or the top bar's panels, or closes the
     * player's menu or leaves its controls, as a remote's Escape or a gamepad's B does. Answers
     * "closed" when it closed something; otherwise "home" on the front page and "page" anywhere
     * else. A site without backInPage() (older than this app) never answers "closed".
     */
    const val BACK = "(function () { try {" +
        " if (typeof backInPage === 'function' && backInPage() === true) return 'closed';" +
        " return location.hash === '' || location.hash === '#/' ? 'home' : 'page';" +
        " } catch (e) { return 'page'; } })()"

    /**
     * The front page, in place of this one, as the site's own Back does when there's nothing to
     * go back to (remoteBack in web/js/remote.js). Replaced, not added, so Back from the front
     * page doesn't return here.
     */
    const val HOME = "location.replace('#/')"

    /** Whether a video on the page is playing, to keep the screen on. */
    const val PLAYING = "(function () { try { return Array.prototype.some.call(document.querySelectorAll('video'), function (v) { return !v.paused && !v.ended; }); } catch (e) { return false; } })()"

    /** Pauses every video, when the app goes out of sight. */
    const val PAUSE = "(function () { try { document.querySelectorAll('video').forEach(function (v) { v.pause(); }); } catch (e) {} })()"

    /** What the system's Back does once the page has had its say. */
    enum class BackStep {
        /** The page closed something; nothing more. */
        DONE,

        /** Go back a page in the WebView's history (the site's pages are #/ addresses in it). */
        HISTORY,

        /** Nothing to go back to, away from the front page: go to the front page ([HOME]). */
        HOME,

        /** Nothing to go back to on the front page (or no answer): ask whether to leave the app. */
        ASK_TO_LEAVE,
    }

    /**
     * The next step from the page's answer to [BACK], as evaluateJavascript gives it (JSON, so
     * "\"closed\""), or null when the page didn't answer in time.
     */
    fun backStep(answer: String?, canGoBack: Boolean): BackStep = when {
        answer == "\"closed\"" -> BackStep.DONE
        canGoBack -> BackStep.HISTORY
        answer == "\"page\"" -> BackStep.HOME
        else -> BackStep.ASK_TO_LEAVE
    }

    /** Whether the answer to [PLAYING] says a video is playing. */
    fun playing(answer: String?): Boolean = answer == "true"
}
