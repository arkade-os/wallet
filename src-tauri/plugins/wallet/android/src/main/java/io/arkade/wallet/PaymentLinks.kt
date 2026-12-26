package io.arkade.wallet

import android.app.Activity
import android.content.Intent
import android.os.Bundle

/** Keeps the first and the newest link until the page takes them. Main thread only. */
internal object PaymentLinks {
    private val waiting = mutableListOf<String>()
    var arrived: () -> Unit = {}

    fun push(url: String?) {
        if (url == null || !WalletPolicy.allowedIntent(url)) return
        if (waiting.size == 2) waiting[1] = url else waiting.add(url)
        arrived()
    }

    fun take(): List<String> = waiting.toList().also { waiting.clear() }
}

/**
 * Links do not go to the main activity. After Android ended the process it would get its first link
 * again, and a new link would arrive before Tauri has created the plugin.
 */
class PaymentLinkActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (savedInstanceState == null && intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY == 0) {
            PaymentLinks.push(intent.dataString)
        }
        packageManager.getLaunchIntentForPackage(packageName)?.let(::startActivity)
        finish()
    }
}
