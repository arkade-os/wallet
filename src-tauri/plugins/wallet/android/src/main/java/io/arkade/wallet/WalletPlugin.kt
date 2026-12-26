package io.arkade.wallet

import android.app.Activity
import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.PersistableBundle
import android.os.SystemClock
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.ActivityResult
import androidx.appcompat.app.AppCompatActivity
import app.tauri.annotation.Command
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.util.UUID
import java.util.concurrent.Executor
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import org.json.JSONArray
import org.json.JSONObject

@InvokeArg
class SecretArgs {
    var key: String = ""
    var value: String = ""
}

@InvokeArg
class TextArgs {
    var text: String = ""
    var title: String? = null
    var sensitive: Boolean = false
}

@InvokeArg
class BackArgs {
    var enabled: Boolean = false
}

@InvokeArg
class BackgroundArgs {
    var enabled: Boolean = false
    var nextExpiryMs: Long? = null
    var messages: Map<String, String> = emptyMap()
}

@InvokeArg
class BackupArgs {
    var contents: String = ""
    var fileName: String = ""
}

/** Tauri keeps this object for the whole process, but Android can replace the activity at any time. */
@TauriPlugin
class WalletPlugin(activity: Activity) : Plugin(activity) {
    private val context = activity.applicationContext
    private val vaultQueue = Executors.newSingleThreadExecutor()
    private val fileQueue = Executors.newSingleThreadExecutor()
    private val vault = AndroidSecretVault(context)
    private val background by lazy { WalletBackground(context) }
    private val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
    private var expiringClip: String? = null
    private var clearAt = 0L
    private val pickerBusy = AtomicBoolean(false)
    private var current: AppCompatActivity? = null
    private val backCallback = object : OnBackPressedCallback(false) {
        override fun handleOnBackPressed() {
            trigger("back", JSObject())
        }
    }

    init {
        PaymentLinks.arrived = { trigger("intent", JSObject()) }
    }

    override fun load(webView: WebView) {
        // The notification plugin creates an unused fallback channel on every launch.
        webView.post { WalletBackground.notificationManager(context).deleteNotificationChannel("default") }
        webView.filterTouchesWhenObscured = true
        webView.viewTreeObserver.addOnWindowFocusChangeListener { focused -> if (focused) clearExpiredClip() }
        (webView.context as? AppCompatActivity)?.let(::attach)
    }

    private fun attach(activity: AppCompatActivity) {
        if (activity === current) return
        current = activity
        activity.window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        backCallback.remove()
        backCallback.isEnabled = false
        activity.onBackPressedDispatcher.addCallback(activity, backCallback)
    }

    /** Commands arrive on the main thread. */
    private fun attempt(invoke: Invoke, operation: () -> Unit) {
        try {
            operation()
        } catch (error: CodedException) {
            invoke.reject(error.cause?.javaClass?.simpleName ?: error.code, error.code)
        } catch (error: Exception) {
            // Only the class name leaves, because the message of a parser repeats the arguments.
            invoke.reject(error.javaClass.simpleName, "UNAVAILABLE")
        }
    }

    private fun Executor.attempt(invoke: Invoke, operation: () -> Unit) =
        execute { this@WalletPlugin.attempt(invoke, operation) }

    @Command
    fun secretGet(invoke: Invoke) = vaultQueue.attempt(invoke) {
        val args = invoke.parseArgs(SecretArgs::class.java)
        invoke.resolve(JSObject().put("value", vault.get(args.key) ?: JSONObject.NULL))
    }

    @Command
    fun secretSet(invoke: Invoke) = vaultQueue.attempt(invoke) {
        val args = invoke.parseArgs(SecretArgs::class.java)
        vault.set(args.key, args.value)
        args.value = ""
        invoke.resolve()
    }

    @Command
    fun secretRemove(invoke: Invoke) = vaultQueue.attempt(invoke) {
        val args = invoke.parseArgs(SecretArgs::class.java)
        vault.remove(args.key)
        invoke.resolve()
    }

    @Command
    fun clipboardRead(invoke: Invoke) = attempt(invoke) {
        val text = clipboard.primaryClip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.text?.toString() ?: ""
        check(text.length <= 1_000_000)
        invoke.resolve(JSObject().put("text", text))
    }

    @Command
    fun clipboardWrite(invoke: Invoke) = attempt(invoke) {
        val args = invoke.parseArgs(TextArgs::class.java)
        check(args.text.length <= 1_000_000 && !args.text.contains('\u0000'))
        val id = if (args.sensitive) UUID.randomUUID().toString() else null
        val clip = ClipData.newPlainText("Arkade", args.text).apply {
            description.extras = PersistableBundle().apply {
                putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true)
                if (id != null) putString("io.arkade.wallet.clip", id)
            }
        }
        clipboard.setPrimaryClip(clip)
        expiringClip = id
        if (id != null) {
            clearAt = SystemClock.elapsedRealtime() + 60_000
            Handler(Looper.getMainLooper()).postDelayed({ clearExpiredClip() }, 60_000)
        }
        invoke.resolve()
    }

    // Android permits clipboard reads only while the app has focus.
    private fun clearExpiredClip() {
        val id = expiringClip ?: return
        if (SystemClock.elapsedRealtime() < clearAt) return
        try {
            val current = clipboard.primaryClipDescription ?: return
            if (current.extras?.getString("io.arkade.wallet.clip") == id) clipboard.clearPrimaryClip()
            expiringClip = null
        } catch (_: SecurityException) {
            // Retry on focus.
        }
    }

    @Command
    fun shareText(invoke: Invoke) = attempt(invoke) {
        val args = invoke.parseArgs(TextArgs::class.java)
        check(args.text.length <= 64_000 && (args.title?.length ?: 0) <= 200)
        val intent = Intent(Intent.ACTION_SEND).apply {
            type = "text/plain"
            putExtra(Intent.EXTRA_TEXT, args.text)
            args.title?.let { putExtra(Intent.EXTRA_SUBJECT, it) }
        }
        checkNotNull(current).startActivity(Intent.createChooser(intent, null))
        invoke.resolve()
    }

    @Command
    fun pendingIntents(invoke: Invoke) = attempt(invoke) {
        invoke.resolve(JSObject().put("urls", JSONArray(PaymentLinks.take())))
    }

    @Command
    fun setBackHandler(invoke: Invoke) = attempt(invoke) {
        backCallback.isEnabled = invoke.parseArgs(BackArgs::class.java).enabled
        invoke.resolve()
    }

    @Command
    fun backgroundStatus(invoke: Invoke) = fileQueue.attempt(invoke) {
        invoke.resolve(background.status())
    }

    @Command
    fun configureBackground(invoke: Invoke) = fileQueue.attempt(invoke) {
        val args = invoke.parseArgs(BackgroundArgs::class.java)
        invoke.resolve(background.configure(args.enabled, args.nextExpiryMs, args.messages))
    }

    @Command
    fun clearBackground(invoke: Invoke) = fileQueue.attempt(invoke) {
        background.clear()
        invoke.resolve()
    }

    @Command
    fun exportBackup(invoke: Invoke) = attempt(invoke) {
        val args = invoke.parseArgs(BackupArgs::class.java)
        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).setType("application/json").putExtra(Intent.EXTRA_TITLE, args.fileName)
        pickFile(invoke, intent, "backupExportResult")
    }

    @Command
    fun importBackup(invoke: Invoke) = attempt(invoke) {
        // Some folders do not know the type of the file, and the picker would refuse it.
        pickFile(invoke, Intent(Intent.ACTION_OPEN_DOCUMENT).setType("*/*"), "backupImportResult")
    }

    private fun pickFile(invoke: Invoke, intent: Intent, callback: String) {
        if (!pickerBusy.compareAndSet(false, true)) throw CodedException("BUSY")
        try {
            startActivityForResult(invoke, intent.addCategory(Intent.CATEGORY_OPENABLE), callback)
        } catch (error: Exception) {
            pickerBusy.set(false)
            throw error
        }
    }

    private fun picked(invoke: Invoke, result: ActivityResult, operation: (Uri) -> JSObject) = fileQueue.attempt(invoke) {
        val answer = try {
            val uri = result.data?.data
            if (result.resultCode != Activity.RESULT_OK || uri == null) throw CodedException("USER_CANCELLED")
            check(uri.scheme == "content")
            operation(uri)
        } finally {
            pickerBusy.set(false)
        }
        invoke.resolve(answer)
    }

    @ActivityCallback
    private fun backupExportResult(invoke: Invoke, result: ActivityResult) = picked(invoke, result) { uri ->
        BackupFile.write(context.contentResolver, uri, invoke.parseArgs(BackupArgs::class.java).contents.toByteArray())
        JSObject()
    }

    @ActivityCallback
    private fun backupImportResult(invoke: Invoke, result: ActivityResult) = picked(invoke, result) { uri ->
        JSObject().put("contents", BackupFile.read(context.contentResolver, uri))
    }

    override fun onPause(activity: AppCompatActivity) {
        trigger("lifecycle", JSObject().put("state", "inactive"))
    }

    override fun onStop(activity: AppCompatActivity) {
        if (activity === current) trigger("lifecycle", JSObject().put("state", "paused"))
    }

    override fun onResume(activity: AppCompatActivity) {
        attach(activity)
        trigger("lifecycle", JSObject().put("state", "resumed"))
    }

    /** A running page does not follow the system text size by itself. */
    override fun onConfigurationChanged(newConfig: Configuration) {
        current?.let(::pages)?.forEach { it.settings.textZoom = (newConfig.fontScale * 100).toInt() }
    }

    override fun onDestroy(activity: AppCompatActivity) {
        if (activity === current) current = null
        if (!activity.isChangingConfigurations) return
        // wry gives the next activity a new page and forgets this one, so its wallet would keep running.
        for (page in pages(activity)) {
            (page.parent as ViewGroup).removeView(page)
            page.destroy()
        }
    }

    private fun pages(activity: Activity): List<WebView> {
        val content = activity.window.findViewById<ViewGroup>(android.R.id.content) ?: return emptyList()
        return (0 until content.childCount).mapNotNull { content.getChildAt(it) as? WebView }
    }
}
