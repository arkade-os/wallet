package io.arkade.wallet

import android.app.Activity
import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.net.Uri
import android.os.PersistableBundle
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
import java.util.concurrent.Executor
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.io.ByteArrayOutputStream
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
}

@InvokeArg
class BackArgs {
    var enabled: Boolean = false
}

@InvokeArg
class BackgroundArgs {
    var enabled: Boolean = false
    var nextExpiryMs: Long? = null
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
    private val pickerBusy = AtomicBoolean(false)
    private var current: AppCompatActivity? = null
    private var pendingIntent: String? = intentUrl(activity.intent)
    private val backCallback = object : OnBackPressedCallback(false) {
        override fun handleOnBackPressed() {
            trigger("back", JSObject())
        }
    }

    override fun load(webView: WebView) {
        (webView.context as? AppCompatActivity)?.let(::attach)
    }

    private fun attach(activity: AppCompatActivity) {
        if (activity === current) return
        current = activity
        activity.window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        backCallback.remove()
        activity.onBackPressedDispatcher.addCallback(activity, backCallback)
    }

    /** Commands arrive on the main thread. */
    private fun attempt(invoke: Invoke, operation: () -> Unit) {
        try {
            operation()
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
        val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        val text = clipboard.primaryClip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.text?.toString() ?: ""
        check(text.length <= 1_000_000)
        invoke.resolve(JSObject().put("text", text))
    }

    @Command
    fun clipboardWrite(invoke: Invoke) = attempt(invoke) {
        val args = invoke.parseArgs(TextArgs::class.java)
        check(args.text.length <= 1_000_000 && !args.text.contains('\u0000'))
        val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        val clip = ClipData.newPlainText("Arkade", args.text).apply {
            description.extras = PersistableBundle().apply {
                putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true)
            }
        }
        clipboard.setPrimaryClip(clip)
        invoke.resolve()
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
        checkNotNull(current).startActivity(Intent.createChooser(intent, "Share from Arkade"))
        invoke.resolve()
    }

    @Command
    fun pendingIntents(invoke: Invoke) = attempt(invoke) {
        val urls = JSONArray(listOfNotNull(pendingIntent))
        pendingIntent = null
        invoke.resolve(JSObject().put("urls", urls))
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
        invoke.resolve(background.configure(args.enabled, args.nextExpiryMs))
    }

    @Command
    fun clearBackground(invoke: Invoke) = fileQueue.attempt(invoke) {
        background.clear()
        invoke.resolve()
    }

    @Command
    fun exportBackup(invoke: Invoke) = attempt(invoke) {
        val args = invoke.parseArgs(BackupArgs::class.java)
        pickFile(invoke, Intent(Intent.ACTION_CREATE_DOCUMENT).putExtra(Intent.EXTRA_TITLE, args.fileName), "backupExportResult")
    }

    @Command
    fun importBackup(invoke: Invoke) = attempt(invoke) {
        pickFile(invoke, Intent(Intent.ACTION_OPEN_DOCUMENT), "backupImportResult")
    }

    private fun pickFile(invoke: Invoke, intent: Intent, callback: String) {
        if (!pickerBusy.compareAndSet(false, true)) {
            invoke.reject("BUSY", "BUSY")
            return
        }
        try {
            startActivityForResult(invoke, intent.addCategory(Intent.CATEGORY_OPENABLE).setType("application/json"), callback)
        } catch (error: Exception) {
            pickerBusy.set(false)
            throw error
        }
    }

    private fun picked(invoke: Invoke, result: ActivityResult, operation: (Uri) -> JSObject) {
        val uri = result.data?.data
        if (result.resultCode != Activity.RESULT_OK || uri == null) {
            pickerBusy.set(false)
            invoke.reject("USER_CANCELLED", "USER_CANCELLED")
            return
        }
        fileQueue.attempt(invoke) {
            val answer = try {
                check(uri.scheme == "content")
                operation(uri)
            } finally {
                pickerBusy.set(false)
            }
            invoke.resolve(answer)
        }
    }

    @ActivityCallback
    private fun backupExportResult(invoke: Invoke, result: ActivityResult) = picked(invoke, result) { uri ->
        val args = invoke.parseArgs(BackupArgs::class.java)
        context.contentResolver.openOutputStream(uri, "wt").use { output ->
            check(output != null)
            output.write(args.contents.toByteArray(Charsets.UTF_8))
        }
        JSObject()
    }

    @ActivityCallback
    private fun backupImportResult(invoke: Invoke, result: ActivityResult) = picked(invoke, result) { uri ->
        val content = ByteArrayOutputStream()
        context.contentResolver.openInputStream(uri).use { input ->
            check(input != null)
            val buffer = ByteArray(8192)
            while (true) {
                val count = input.read(buffer)
                if (count < 0) break
                check(content.size().toLong() + count <= BackupPolicy.MAX_BYTES)
                content.write(buffer, 0, count)
            }
        }
        JSObject().put("contents", BackupPolicy.decode(content.toByteArray()))
    }

    override fun onNewIntent(intent: Intent) {
        pendingIntent = intentUrl(intent) ?: return
        trigger("intent", JSObject())
    }

    override fun onPause(activity: AppCompatActivity) {
        trigger("lifecycle", JSObject().put("state", "paused"))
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

    private fun intentUrl(intent: Intent?): String? = intent?.takeIf { it.action == Intent.ACTION_VIEW }
        ?.dataString?.takeIf { WalletPolicy.allowedIntent(it) }
}
