package box.wapa.app

import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.ActivityInfo
import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import android.net.http.SslError
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.CookieManager
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat

/**
 * The web app, in a WebView: the server's pages and nothing else (Server.opens). Sign-in, the
 * player, the remote's arrows and everything else are the site's own; the app adds Back, full
 * screen video, keeping the screen on while a video plays, and picking files to upload.
 */
class MainActivity : ComponentActivity() {

    private lateinit var server: Server
    private var tv = false

    /** Null before the page is set up, and once it's gone (closed, or its process ended). */
    private var web: WebView? = null
    private lateinit var problem: View
    private lateinit var problemText: TextView
    private lateinit var fullscreen: FrameLayout

    private val handler = Handler(Looper.getMainLooper())

    /** The page that failed to load, while the problem panel says why. */
    private var failedUrl: String? = null

    /** Where the page was when its process ended, to open it there again. */
    private var lastUrl: String? = null

    /** A video (or a game) shown full screen, and how to tell the page it left full screen. */
    private var video: View? = null
    private var videoDone: WebChromeClient.CustomViewCallback? = null

    private var leaveDialog: AlertDialog? = null
    private var pickedFiles: ValueCallback<Array<Uri>>? = null

    private val pickFiles = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        pickedFiles?.onReceiveValue(picked(result.resultCode, result.data))
        pickedFiles = null
    }

    private val back = object : OnBackPressedCallback(true) {
        override fun handleOnBackPressed() {
            onBack()
        }
    }

    // Every few seconds while the app shows: is a video playing? Then the screen stays on.
    private val watchVideo = object : Runnable {
        override fun run() {
            web?.evaluateJavascript(Page.PLAYING) { answer -> keepScreenOn(Page.playing(answer)) }
            handler.postDelayed(this, WATCH_EVERY_MS)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge(SystemBarStyle.dark(Color.TRANSPARENT), SystemBarStyle.dark(Color.TRANSPARENT))
        super.onCreate(savedInstanceState)
        val saved = Saved.server(this)
        if (saved == null) {
            // First run: the address comes first.
            startActivity(Intent(this, SetupActivity::class.java))
            finish()
            return
        }
        server = saved
        tv = isTv(this)

        setContentView(R.layout.activity_main)
        padForBars(findViewById(R.id.page))
        problem = findViewById(R.id.problem)
        problemText = findViewById(R.id.problem_text)
        fullscreen = findViewById(R.id.fullscreen)
        findViewById<View>(R.id.retry).setOnClickListener { retry() }
        findViewById<View>(R.id.change_server).setOnClickListener { changeServer() }
        onBackPressedDispatcher.addCallback(this, back)

        val view = findViewById<WebView>(R.id.web)
        web = view
        setUp(view)
        // After the system closed the app in the background: the same pages, with their history.
        val restored = savedInstanceState?.let { view.restoreState(it) } != null
        if (!restored) {
            view.loadUrl(savedInstanceState?.getString(URL)?.takeIf(server::owns) ?: server.startUrl(tv))
        }
        view.requestFocus()
    }

    @SuppressLint("SetJavaScriptEnabled") // the web app is JavaScript; it's the only site shown
    private fun setUp(view: WebView) {
        view.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true                  // settings, TV mode and the player's place live in localStorage
            mediaPlaybackRequiresUserGesture = false  // the next episode starts by itself, and a TV has no taps
            allowFileAccess = false                   // the app shows no files of its own
            allowContentAccess = false
            javaScriptCanOpenWindowsAutomatically = false
            setSupportMultipleWindows(false)          // a link to a new window loads here, through the link rule
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            setGeolocationEnabled(false)
            // The site and its logs can tell the app from a browser.
            userAgentString = "$userAgentString wapa-box-app/${BuildConfig.VERSION_NAME}"
        }
        // Cookies (the sign-in) and localStorage are kept between runs, as in a browser.
        CookieManager.getInstance().apply {
            setAcceptCookie(true)
            setAcceptThirdPartyCookies(view, false)
        }
        // Chrome's inspector (chrome://inspect) only for debug builds.
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        view.setBackgroundColor(getColor(R.color.bg))
        view.webViewClient = Pages()
        view.webChromeClient = Chrome()
        view.setDownloadListener { _, _, _, _, _ -> toast(getString(R.string.no_downloads)) }
    }

    private inner class Pages : WebViewClient() {

        override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
            if (request == null) return true
            val uri = request.url
            return when (server.opens(uri.toString())) {
                Opens.APP -> false
                Opens.OUTSIDE -> {
                    // A frame inside the page can't take the app somewhere else.
                    if (request.isForMainFrame) openOutside(uri)
                    true
                }
                Opens.NOWHERE -> {
                    if (request.isForMainFrame) toast(getString(R.string.link_blocked))
                    true
                }
            }
        }

        override fun onPageFinished(view: WebView?, url: String?) {
            if (url != failedUrl) hideProblem()
        }

        override fun onReceivedError(view: WebView?, request: WebResourceRequest?, error: WebResourceError?) {
            if (request == null || !request.isForMainFrame) return
            // A load that was stopped (another one started, or it turned into a download) isn't
            // a server that can't be reached.
            if (error?.description?.contains("ERR_ABORTED") == true) return
            showProblem(request.url.toString(), getString(R.string.error_unreachable, server.name, error?.description ?: ""))
        }

        @SuppressLint("WebViewClientOnReceivedSslError") // it never goes on: cancel is the answer
        override fun onReceivedSslError(view: WebView?, handler: SslErrorHandler?, error: SslError?) {
            handler?.cancel()
            val url = error?.url ?: return
            if (server.owns(url)) showProblem(url, getString(R.string.error_certificate, server.name))
        }

        override fun onRenderProcessGone(view: WebView?, detail: RenderProcessGoneDetail?): Boolean {
            // The page's process ended: the system needed its memory, or it crashed. This WebView
            // can't be used again, so the screen starts afresh on the same page.
            lastUrl = view?.url
            dropWeb()
            recreate()
            return true
        }
    }

    private inner class Chrome : WebChromeClient() {

        override fun onShowCustomView(view: View?, callback: WebChromeClient.CustomViewCallback?) {
            if (view == null || callback == null) return
            enterFullscreen(view, callback)
        }

        override fun onHideCustomView() {
            closeFullscreen()
        }

        override fun onShowFileChooser(
            webView: WebView?,
            filePathCallback: ValueCallback<Array<Uri>>?,
            fileChooserParams: WebChromeClient.FileChooserParams?,
        ): Boolean {
            if (filePathCallback == null) return false
            return pick(filePathCallback, fileChooserParams)
        }

        // No camera, microphone or anything else: the app asks the system for none of them.
        override fun onPermissionRequest(request: PermissionRequest?) {
            request?.deny()
        }

        // An empty poster instead of WebView's grey one, on a video that hasn't drawn yet.
        override fun getDefaultVideoPoster(): Bitmap? = Bitmap.createBitmap(1, 1, Bitmap.Config.ARGB_8888)
    }

    // Back, in order: out of full screen; whatever is open on the page (the site's backInPage);
    // the previous page; the front page; then ask whether to leave, where the server's address can
    // also be changed.
    private fun onBack() {
        val view = web ?: run { finish(); return }
        if (video != null) {
            leaveFullscreen()
            return
        }
        if (problem.visibility == View.VISIBLE) {
            askToLeave()
            return
        }
        var answered = false
        val decide: (String?) -> Unit = { answer ->
            if (!answered && web === view) {
                answered = true
                when (Page.backStep(answer, view.canGoBack())) {
                    Page.BackStep.DONE -> Unit
                    Page.BackStep.HISTORY -> view.goBack()
                    Page.BackStep.HOME -> view.evaluateJavascript(Page.HOME, null)
                    Page.BackStep.ASK_TO_LEAVE -> askToLeave()
                }
            }
        }
        view.evaluateJavascript(Page.BACK) { decide(it) }
        // A page too busy to answer doesn't leave Back stuck.
        handler.postDelayed({ decide(null) }, BACK_WAIT_MS)
    }

    private fun askToLeave() {
        if (leaveDialog?.isShowing == true) return
        leaveDialog = AlertDialog.Builder(this, android.R.style.Theme_Material_Dialog_Alert)
            .setTitle(R.string.leave_title)
            .setMessage(getString(R.string.leave_message, server.name, BuildConfig.VERSION_NAME))
            .setPositiveButton(R.string.leave) { _, _ -> finish() }
            .setNeutralButton(R.string.setup_address) { _, _ -> changeServer() }
            .setNegativeButton(R.string.stay, null)
            .show()
    }

    private fun changeServer() {
        startActivity(Intent(this, SetupActivity::class.java))
    }

    /** Another site, or a mail or phone link: the app that handles it, if there is one. */
    private fun openOutside(uri: Uri) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE))
        } catch (e: ActivityNotFoundException) {
            // A TV often has no browser.
            toast(getString(R.string.no_app_for_link, uri.host ?: uri.toString()))
        }
    }

    private fun showProblem(url: String, text: String) {
        // The first reason given stays: a bad certificate, then the failed load it caused.
        if (url == failedUrl && problem.visibility == View.VISIBLE) return
        failedUrl = url
        problemText.text = text
        problem.visibility = View.VISIBLE
        findViewById<View>(R.id.retry).requestFocus()
    }

    private fun hideProblem() {
        failedUrl = null
        if (problem.visibility != View.VISIBLE) return
        problem.visibility = View.GONE
        web?.requestFocus()
    }

    private fun retry() {
        val view = web ?: return
        failedUrl = null
        problemText.text = getString(R.string.checking, server.name)
        if (view.url == null) view.loadUrl(server.startUrl(tv)) else view.reload()
    }

    private fun enterFullscreen(view: View, done: WebChromeClient.CustomViewCallback) {
        if (video != null) {
            done.onCustomViewHidden()
            return
        }
        video = view
        videoDone = done
        fullscreen.addView(view, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        fullscreen.visibility = View.VISIBLE
        bars().hide(WindowInsetsCompat.Type.systemBars())
        // A phone turns sideways for the video; a TV already is.
        if (!tv) requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
        view.requestFocus()
    }

    /** Full screen is over (the page said so, or Back): the page as it was. */
    private fun closeFullscreen() {
        val view = video ?: return
        video = null
        videoDone = null
        fullscreen.removeView(view)
        fullscreen.visibility = View.GONE
        bars().show(WindowInsetsCompat.Type.systemBars())
        requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
        web?.requestFocus()
    }

    /** Back in full screen: leave it, and tell the page. */
    private fun leaveFullscreen() {
        val done = videoDone
        closeFullscreen()
        done?.onCustomViewHidden()
    }

    private fun bars(): WindowInsetsControllerCompat =
        WindowCompat.getInsetsController(window, window.decorView).apply {
            systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        }

    private fun keepScreenOn(on: Boolean) {
        if (on) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    }

    /** Files to upload (a .torrent, an image to look up): the system's file picker. */
    private fun pick(callback: ValueCallback<Array<Uri>>, params: WebChromeClient.FileChooserParams?): Boolean {
        pickedFiles?.onReceiveValue(null)
        pickedFiles = callback
        val accept = params?.acceptTypes.orEmpty().flatMap { it.split(',') }.map { it.trim() }.filter { it.isNotEmpty() }
        val intent = Intent(Intent.ACTION_GET_CONTENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType("*/*")
            .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params?.mode == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE)
        // Only when every accepted kind is a type (image/*): a file ending (.torrent) has no
        // type the picker knows, so then every file is offered and the site checks.
        if (accept.isNotEmpty() && accept.all { '/' in it }) intent.putExtra(Intent.EXTRA_MIME_TYPES, accept.toTypedArray())
        return try {
            pickFiles.launch(intent)
            true
        } catch (e: ActivityNotFoundException) {
            pickedFiles = null
            toast(getString(R.string.no_file_picker))
            false
        }
    }

    private fun picked(resultCode: Int, data: Intent?): Array<Uri>? {
        if (resultCode != Activity.RESULT_OK || data == null) return null
        val clip = data.clipData
        if (clip != null && clip.itemCount > 0) return Array(clip.itemCount) { clip.getItemAt(it).uri }
        return data.data?.let { arrayOf(it) }
    }

    private fun toast(text: String) {
        Toast.makeText(this, text, Toast.LENGTH_LONG).show()
    }

    /** Takes the WebView out and frees it. */
    private fun dropWeb() {
        val view = web ?: return
        web = null
        (view.parent as? ViewGroup)?.removeView(view)
        view.destroy()
    }

    override fun onResume() {
        super.onResume()
        web?.onResume()
        handler.removeCallbacks(watchVideo)
        handler.post(watchVideo)
    }

    override fun onPause() {
        handler.removeCallbacks(watchVideo)
        web?.onPause()
        // A fresh sign-in is written down now, not only when the app closes.
        CookieManager.getInstance().flush()
        super.onPause()
    }

    override fun onStop() {
        // Out of sight (Home, another app, the TV's screensaver): videos pause.
        web?.evaluateJavascript(Page.PAUSE, null)
        keepScreenOn(false)
        super.onStop()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        val view = web
        if (view != null) {
            view.saveState(outState)
            view.url?.let { outState.putString(URL, it) }
        } else {
            lastUrl?.let { outState.putString(URL, it) }
        }
    }

    override fun onDestroy() {
        handler.removeCallbacksAndMessages(null)
        leaveDialog?.dismiss()
        pickedFiles?.onReceiveValue(null)
        pickedFiles = null
        dropWeb()
        super.onDestroy()
    }

    private companion object {
        const val URL = "url"
        const val WATCH_EVERY_MS = 10_000L
        const val BACK_WAIT_MS = 1_500L
    }
}
