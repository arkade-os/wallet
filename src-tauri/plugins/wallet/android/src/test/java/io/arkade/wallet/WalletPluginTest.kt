package io.arkade.wallet

import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.content.res.Configuration
import android.os.Looper
import android.webkit.WebView
import androidx.appcompat.app.AppCompatActivity
import app.tauri.plugin.Invoke
import com.fasterxml.jackson.databind.ObjectMapper
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf

@RunWith(RobolectricTestRunner::class)
class WalletPluginTest {
    class RestartingActivity : AppCompatActivity() {
        override fun isChangingConfigurations() = true
    }

    private val answers = LinkedBlockingQueue<String>()

    private fun call(command: (Invoke) -> Unit, args: String = "{}"): String? {
        command(Invoke(1, "", 0, 1, { _, answer -> answers.add(answer) }, args, ObjectMapper()))
        return answers.poll(10, TimeUnit.SECONDS)
    }

    @Test
    fun onlyTheOriginalSensitiveClipExpires() {
        val activity = Robolectric.buildActivity(AppCompatActivity::class.java).create().get()
        val plugin = WalletPlugin(activity)
        val clipboard = activity.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        val args = """{"text":"example","sensitive":true}"""
        call(plugin::clipboardWrite, args)
        assertTrue(clipboard.hasPrimaryClip())
        assertTrue(clipboard.primaryClipDescription!!.extras!!.getBoolean(ClipDescription.EXTRA_IS_SENSITIVE))
        shadowOf(Looper.getMainLooper()).idleFor(61, TimeUnit.SECONDS)
        assertFalse(clipboard.hasPrimaryClip())
        call(plugin::clipboardWrite, args)
        clipboard.setPrimaryClip(ClipData.newPlainText("new", "replacement"))
        shadowOf(Looper.getMainLooper()).idleFor(61, TimeUnit.SECONDS)
        assertEquals("replacement", clipboard.primaryClip!!.getItemAt(0).text)
    }

    @Test
    fun ordinaryWalletCopiesHidePreviewsAndOutliveThePreviousSecret() {
        val activity = Robolectric.buildActivity(AppCompatActivity::class.java).create().get()
        val plugin = WalletPlugin(activity)
        val clipboard = activity.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        for (args in listOf("""{"text":"example","sensitive":false}""", """{"text":"example"}""")) {
            call(plugin::clipboardWrite, """{"text":"example","sensitive":true}""")
            assertEquals("null", call(plugin::clipboardWrite, args))
            assertTrue(clipboard.primaryClipDescription!!.extras!!.getBoolean(ClipDescription.EXTRA_IS_SENSITIVE))
            shadowOf(Looper.getMainLooper()).idleFor(61, TimeUnit.SECONDS)
            assertEquals("example", clipboard.primaryClip!!.getItemAt(0).text)
        }
    }

    @Test
    fun theVaultStillAnswersAfterTheActivityIsGone() {
        val activity = Robolectric.buildActivity(AppCompatActivity::class.java).create().get()
        val plugin = WalletPlugin(activity)
        plugin.onDestroy(activity)
        assertEquals("null", call(plugin::secretRemove, """{"key":"encrypted_mnemonic"}"""))
    }

    @Test
    fun aRestartEndsTheOldPageAndMovesBackToTheNewActivity() {
        val first = Robolectric.buildActivity(RestartingActivity::class.java).create().get()
        val page = WebView(first)
        first.window.setContentView(page)
        val plugin = WalletPlugin(first)
        plugin.load(page)
        plugin.onConfigurationChanged(Configuration().apply { fontScale = 1.5f })
        assertEquals(150, page.settings.textZoom)
        plugin.onDestroy(first)
        assertTrue(shadowOf(page).wasDestroyCalled())
        assertNull(page.parent)

        val second = Robolectric.buildActivity(AppCompatActivity::class.java).create().start().get()
        plugin.onResume(second)
        assertFalse(second.onBackPressedDispatcher.hasEnabledCallbacks())
        assertEquals("null", call(plugin::setBackHandler, """{"enabled":true}"""))
        assertTrue(second.onBackPressedDispatcher.hasEnabledCallbacks())
    }
}
