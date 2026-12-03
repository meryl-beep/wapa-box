package box.wapa.app

import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import android.view.KeyEvent
import android.view.View
import android.view.inputmethod.EditorInfo
import android.widget.EditText
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import kotlin.concurrent.thread

/**
 * The server's address: asked on first run, and changed later from the Back menu or when the
 * server can't be reached. Checks the address answers like wapa-box before keeping it.
 */
class SetupActivity : ComponentActivity() {

    private lateinit var address: EditText
    private lateinit var status: TextView
    private var checking = false

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge(SystemBarStyle.dark(Color.TRANSPARENT), SystemBarStyle.dark(Color.TRANSPARENT))
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_setup)
        padForBars(findViewById(R.id.root))

        address = findViewById(R.id.address)
        status = findViewById(R.id.status)
        findViewById<TextView>(R.id.version).text = getString(R.string.version, BuildConfig.VERSION_NAME)
        findViewById<View>(R.id.connect).setOnClickListener { connect() }
        address.setOnEditorActionListener { _, action, event ->
            val enter = event != null && event.keyCode == KeyEvent.KEYCODE_ENTER && event.action == KeyEvent.ACTION_DOWN
            if (action == EditorInfo.IME_ACTION_GO || enter) {
                connect()
                true
            } else {
                false
            }
        }
        if (savedInstanceState == null) {
            Saved.server(this)?.let { address.setText(it.name) }
        }
        address.requestFocus()
    }

    private fun connect() {
        if (checking) return
        when (val parsed = Server.parse(address.text.toString())) {
            is Parsed.Bad -> say(getString(problemText(parsed.problem)), error = true)
            is Parsed.Ok -> check(parsed.server)
        }
    }

    private fun check(server: Server) {
        checking = true
        say(getString(R.string.checking, server.name), error = false)
        thread(name = "server-check") {
            val result = ServerCheck.check(server)
            runOnUiThread {
                checking = false
                if (isFinishing || isDestroyed) return@runOnUiThread
                if (result == ServerCheck.Result.Ok) {
                    Saved.saveServer(this, server)
                    // A fresh start of the web app on the new address, with nothing of the old one
                    // left behind this screen.
                    startActivity(
                        Intent(this, MainActivity::class.java)
                            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK),
                    )
                    finish()
                } else {
                    say(resultText(server, result), error = true)
                }
            }
        }
    }

    private fun say(text: String, error: Boolean) {
        status.setTextColor(getColor(if (error) R.color.alert else R.color.bone))
        status.text = text
    }

    private fun problemText(problem: Problem): Int = when (problem) {
        Problem.EMPTY -> R.string.problem_empty
        Problem.NOT_HTTPS -> R.string.problem_not_https
        Problem.NOT_AN_ADDRESS -> R.string.problem_not_an_address
        Problem.HAS_PATH -> R.string.problem_has_path
        Problem.HAS_SIGN_IN -> R.string.problem_has_sign_in
    }

    private fun resultText(server: Server, result: ServerCheck.Result): String {
        val name = server.name
        return when (result) {
            ServerCheck.Result.Ok -> ""
            ServerCheck.Result.NoName -> getString(R.string.check_no_name, name)
            ServerCheck.Result.NoAnswer -> getString(R.string.check_no_answer, name)
            ServerCheck.Result.Certificate -> getString(R.string.check_certificate, name)
            is ServerCheck.Result.Redirect -> getString(R.string.check_redirect, name, result.to)
            is ServerCheck.Result.Status -> getString(R.string.check_status, name, result.code)
            ServerCheck.Result.NotWapaBox -> getString(R.string.check_not_wapa_box, name)
        }
    }
}

/** Keeps a view's content clear of the status and navigation bars, a notch, and the keyboard. */
internal fun padForBars(view: View) {
    ViewCompat.setOnApplyWindowInsetsListener(view) { v, insets ->
        val bars = insets.getInsets(
            WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime(),
        )
        v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
        WindowInsetsCompat.CONSUMED
    }
}
