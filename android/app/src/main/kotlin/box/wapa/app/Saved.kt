package box.wapa.app

import android.app.UiModeManager
import android.content.Context
import android.content.pm.PackageManager
import android.content.res.Configuration

/** What the app keeps: the server's address, and nothing else. Passwords stay in the site. */
object Saved {
    private const val FILE = "wapa-box"
    private const val SERVER = "server"

    fun server(context: Context): Server? =
        context.getSharedPreferences(FILE, Context.MODE_PRIVATE).getString(SERVER, null)?.let(Server::fromOrigin)

    fun saveServer(context: Context, server: Server) {
        context.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit().putString(SERVER, server.origin).apply()
    }
}

/** Whether this is a TV (Android TV, Google TV): the site then opens in TV mode. */
fun isTv(context: Context): Boolean {
    val ui = context.getSystemService(UiModeManager::class.java)
    return ui?.currentModeType == Configuration.UI_MODE_TYPE_TELEVISION ||
        context.packageManager.hasSystemFeature(PackageManager.FEATURE_LEANBACK)
}
