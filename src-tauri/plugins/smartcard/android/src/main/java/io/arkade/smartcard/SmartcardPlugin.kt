package io.arkade.smartcard

import android.app.Activity
import android.nfc.NfcAdapter
import android.nfc.Tag
import android.nfc.tech.IsoDep
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.webkit.WebView
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.Lifecycle
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.util.concurrent.Executors

private class CardAnswer(private val invoke: Invoke) : Answer {
    override fun resolve(reply: String) = invoke.resolve(JSObject().put("reply", reply))
    override fun reject(code: String) = invoke.reject(code, code)
}

private class AndroidReader(
    private val adapter: NfcAdapter,
    private val activity: Activity,
    private val main: Handler,
) : Reader {
    private var lastTag: Tag? = null
    private var active = false

    override fun enable(found: (Card) -> Unit) {
        active = true
        val flags = NfcAdapter.FLAG_READER_NFC_A or NfcAdapter.FLAG_READER_NFC_B or
            NfcAdapter.FLAG_READER_SKIP_NDEF_CHECK
        adapter.enableReaderMode(activity, { tag ->
            main.post {
                if (!active) return@post
                lastTag = tag
                val iso = IsoDep.get(tag) ?: return@post
                found(object : Card {
                    override fun connect(timeoutMs: Int) {
                        iso.connect()
                        iso.timeout = timeoutMs
                    }
                    override fun transceive(command: ByteArray): ByteArray = iso.transceive(command)
                    override fun close() = iso.close()
                })
            }
        }, flags, null)
    }

    override fun disable() {
        active = false
        // Otherwise Android may immediately dispatch the still-present card to another app.
        lastTag?.let { runCatching { adapter.ignore(it, 1_000, null, null) } }
        adapter.disableReaderMode(activity)
    }
}

@TauriPlugin
class SmartcardPlugin(activity: Activity) : Plugin(activity) {
    private val context = activity.applicationContext
    private val main = Handler(Looper.getMainLooper())
    private val session = ReaderSession(
        Executors.newCachedThreadPool(), { main.post(it) }, SystemClock::elapsedRealtime,
        { task, delay -> main.postDelayed(task, delay) }, { main.removeCallbacks(it) },
    )
    private var current: AppCompatActivity? = null

    override fun load(webView: WebView) {
        val host = webView.context as? AppCompatActivity ?: return
        if (host.lifecycle.currentState == Lifecycle.State.RESUMED) onResume(host)
    }

    override fun onResume(activity: AppCompatActivity) {
        if (activity !== current) session.close("ABSENT")
        current = activity
    }

    override fun onPause(activity: AppCompatActivity) {
        if (activity !== current) return
        current = null
        session.close("ABSENT")
    }

    override fun onDestroy(activity: AppCompatActivity) = onPause(activity)

    private fun adapter() = runCatching { NfcAdapter.getDefaultAdapter(context) }.getOrNull()

    @Command
    fun nfcStatus(invoke: Invoke) {
        val adapter = adapter()
        val enabled = runCatching { adapter?.isEnabled == true }.getOrDefault(false)
        invoke.resolve(JSObject().put("supported", adapter != null).put("enabled", enabled))
    }

    @Command
    fun connect(invoke: Invoke) {
        val answer = CardAnswer(invoke)
        session.close()
        val host = current ?: return answer.reject("ABSENT")
        val adapter = adapter() ?: return answer.reject("UNAVAILABLE")
        try {
            if (!adapter.isEnabled) return answer.reject("DISABLED")
            val args = invoke.getArgs()
            val reader = AndroidReader(adapter, host, main)
            session.connect(reader, args.getString("application"), args.getLong("timeoutMs"), answer)
        } catch (_: Exception) {
            answer.reject("FAILED")
        }
    }

    @Command
    fun transmit(invoke: Invoke) {
        val answer = CardAnswer(invoke)
        val command = try { invoke.getArgs().getString("command") } catch (_: Exception) {
            return answer.reject("FAILED")
        }
        session.transmit(command, answer)
    }

    @Command
    fun show(invoke: Invoke) = invoke.resolve()

    @Command
    fun disconnect(invoke: Invoke) {
        session.close()
        invoke.resolve()
    }
}
