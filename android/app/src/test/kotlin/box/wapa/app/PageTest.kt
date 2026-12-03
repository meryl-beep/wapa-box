package box.wapa.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** What Back does after asking the page (Page.backStep), and reading whether a video plays. */
class PageTest {

    @Test fun thePageClosedSomething() {
        assertEquals(Page.BackStep.DONE, Page.backStep("\"closed\"", canGoBack = true))
        assertEquals(Page.BackStep.DONE, Page.backStep("\"closed\"", canGoBack = false))
    }

    @Test fun otherwiseThePreviousPage() {
        assertEquals(Page.BackStep.HISTORY, Page.backStep("\"page\"", canGoBack = true))
        assertEquals(Page.BackStep.HISTORY, Page.backStep("\"home\"", canGoBack = true))
        assertEquals(Page.BackStep.HISTORY, Page.backStep(null, canGoBack = true))
    }

    @Test fun withNoPreviousPageTheFrontPage() {
        assertEquals(Page.BackStep.HOME, Page.backStep("\"page\"", canGoBack = false))
    }

    @Test fun onTheFrontPageAskToLeave() {
        assertEquals(Page.BackStep.ASK_TO_LEAVE, Page.backStep("\"home\"", canGoBack = false))
    }

    @Test fun noAnswerAsksToLeave() {
        // The page didn't answer in time, or the script failed.
        assertEquals(Page.BackStep.ASK_TO_LEAVE, Page.backStep(null, canGoBack = false))
        assertEquals(Page.BackStep.ASK_TO_LEAVE, Page.backStep("null", canGoBack = false))
        assertEquals(Page.BackStep.ASK_TO_LEAVE, Page.backStep("true", canGoBack = false))
    }

    @Test fun theScriptsAskForTheSitesBack() {
        assertTrue(Page.BACK.contains("backInPage()"))
        assertTrue(Page.HOME.contains("location.replace('#/')"))
    }

    @Test fun playing() {
        assertTrue(Page.playing("true"))
        assertFalse(Page.playing("false"))
        assertFalse(Page.playing("null"))
        assertFalse(Page.playing(null))
    }
}
