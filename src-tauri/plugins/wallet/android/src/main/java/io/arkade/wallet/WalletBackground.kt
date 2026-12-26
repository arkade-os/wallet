package io.arkade.wallet

import android.Manifest
import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.os.Build
import androidx.annotation.Keep
import androidx.work.Data
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequest
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import app.tauri.plugin.JSObject
import io.arkade.wallet.host.R
import java.util.concurrent.TimeUnit
import org.json.JSONObject

internal object ExpiryReminderPolicy {
    const val DAY_MS = 86_400_000L
    const val MIN_EPOCH_MS = 946_684_800_000L
    const val MAX_FUTURE_MS = 5L * 366 * DAY_MS

    fun validate(expiry: Long?, now: Long): Long? {
        require(expiry == null || expiry in MIN_EPOCH_MS..(now + MAX_FUTURE_MS)) {
            "Wallet expiry must be an epoch timestamp in milliseconds."
        }
        return expiry
    }

    fun firstAt(expiry: Long, now: Long): Long =
        minOf(expiry - DAY_MS, expiry - minOf(3 * DAY_MS, (expiry - now) / 2)).coerceAtLeast(now)

    fun delay(expiry: Long, now: Long): Long = (expiry - DAY_MS - now).coerceAtLeast(0)

    fun pending(enabled: Boolean, expiry: Long?, permission: Boolean, deliveredThrough: Long): Boolean =
        enabled && permission && expiry != null && expiry > deliveredThrough

    fun fingerprint(expiry: Long): String = "expiry-v2:$expiry"
}

class WalletBackground(private val context: Context) {
    fun status(): JSObject = synchronized(lock) { snapshot() }

    fun configure(enabled: Boolean, nextExpiryMs: Long?, messages: Map<String, String> = emptyMap()): JSObject = synchronized(lock) {
        val now = System.currentTimeMillis()
        val expiry = ExpiryReminderPolicy.validate(nextExpiryMs, now)
        val prefs = preferences(context)
        val previous = deadline(prefs)
        check(prefs.edit().putBoolean(ENABLED, enabled).apply {
            if (expiry == null) {
                remove(EXPIRY)
                remove(FIRST_AT)
            } else {
                putLong(EXPIRY, expiry)
                if (previous != expiry || !prefs.contains(FIRST_AT)) putLong(FIRST_AT, ExpiryReminderPolicy.firstAt(expiry, now))
            }
            for (key in listOf("channel", "title", "due", "expired")) {
                messages[key]?.let { require(it.length in 1..256); putString(key, it) }
            }
        }.commit())
        if (!enabled || expiry == null || previous != expiry) notificationManager(context).cancel(NOTIFICATION_ID)

        val manager = WorkManager.getInstance(context)
        if (!ExpiryReminderPolicy.pending(enabled, expiry, permissionGranted(context), prefs.getLong(DELIVERED, 0))) {
            manager.cancelUniqueWork(WORK_NAME).result.get(10, TimeUnit.SECONDS)
            return@synchronized snapshot()
        }

        createChannel(context)
        val fingerprint = ExpiryReminderPolicy.fingerprint(expiry!!)
        val matching = manager.getWorkInfosForUniqueWork(WORK_NAME).get(10, TimeUnit.SECONDS)
            .any { !it.state.isFinished && it.tags.contains(fingerprint) }
        fun request(at: Long, early: Boolean) = OneTimeWorkRequest.Builder(WalletExpiryWorker::class.java)
            .setInputData(Data.Builder().putLong(EXPIRY, expiry).putBoolean(EARLY, early).build())
            .addTag(fingerprint)
            .apply { if (early) addTag(EARLY) }
            .setInitialDelay((at - now).coerceAtLeast(0), TimeUnit.MILLISECONDS)
            .build()
        val finalAt = expiry - ExpiryReminderPolicy.DAY_MS
        val requests = mutableListOf(request(finalAt, false))
        val firstAt = prefs.getLong(FIRST_AT, finalAt)
        if (now < finalAt && firstAt < finalAt && prefs.getLong(EARLY_DELIVERED, 0) < expiry) {
            requests.add(request(firstAt, true))
        }
        manager.enqueueUniqueWork(
            WORK_NAME,
            if (matching) ExistingWorkPolicy.KEEP else ExistingWorkPolicy.REPLACE,
            requests,
        ).result.get(10, TimeUnit.SECONDS)
        snapshot()
    }

    fun clear(): Unit = synchronized(lock) {
        check(preferences(context).edit().clear().commit())
        try {
            WorkManager.getInstance(context).cancelUniqueWork(WORK_NAME).result.get(10, TimeUnit.SECONDS)
        } finally {
            notificationManager(context).cancel(NOTIFICATION_ID)
        }
    }

    private fun snapshot(): JSObject {
        val prefs = preferences(context)
        val expiry = deadline(prefs)
        val enabled = prefs.getBoolean(ENABLED, false)
        val permission = permissionGranted(context)
        val pending = ExpiryReminderPolicy.pending(enabled, expiry, permission, prefs.getLong(DELIVERED, 0))
        val scheduled = pending && WorkManager.getInstance(context).getWorkInfosForUniqueWork(WORK_NAME)
            .get(10, TimeUnit.SECONDS).any { !it.state.isFinished && it.tags.contains(ExpiryReminderPolicy.fingerprint(expiry!!)) }
        return JSObject().apply {
            put("supported", true)
            put("enabled", enabled)
            put("permissionGranted", permission)
            put("nextExpiryMs", expiry ?: JSONObject.NULL)
            put("reminderAtMs", expiry?.let {
                val last = it - ExpiryReminderPolicy.DAY_MS
                if (prefs.getLong(EARLY_DELIVERED, 0) < it) prefs.getLong(FIRST_AT, last) else last
            } ?: JSONObject.NULL)
            put("scheduled", scheduled)
        }
    }

    internal companion object {
        val lock = Any()
        const val WORK_NAME = "arkade-wallet-expiry"
        const val CHANNEL = "arkade-wallet-reminders"
        const val NOTIFICATION_ID = 23_419
        const val ENABLED = "enabled"
        const val EXPIRY = "nextExpiryMs"
        const val DELIVERED = "deliveredThroughMs"
        const val EARLY_DELIVERED = "earlyDeliveredThroughMs"
        const val EARLY = "earlyReminder"
        const val FIRST_AT = "firstAtMs"

        fun preferences(context: Context): SharedPreferences =
            context.getSharedPreferences("arkade-wallet-background", Context.MODE_PRIVATE)

        fun deadline(prefs: SharedPreferences): Long? =
            prefs.getLong(EXPIRY, 0).takeIf { it >= ExpiryReminderPolicy.MIN_EPOCH_MS }

        fun notificationManager(context: Context): NotificationManager =
            context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

        fun permissionGranted(context: Context): Boolean {
            if (Build.VERSION.SDK_INT >= 33 && context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) !=
                PackageManager.PERMISSION_GRANTED) return false
            val manager = notificationManager(context)
            if (!manager.areNotificationsEnabled()) return false
            return manager.getNotificationChannel(CHANNEL)?.importance != NotificationManager.IMPORTANCE_NONE
        }

        fun createChannel(context: Context) {
            val channel = preferences(context).getString("channel", "Wallet reminders")
            notificationManager(context).createNotificationChannel(
                NotificationChannel(CHANNEL, channel, NotificationManager.IMPORTANCE_DEFAULT).apply {
                    lockscreenVisibility = Notification.VISIBILITY_PRIVATE
                },
            )
        }
    }
}

@Keep
class WalletExpiryWorker(context: Context, parameters: WorkerParameters) : Worker(context, parameters) {
    @SuppressLint("MissingPermission")
    override fun doWork(): Result = synchronized(WalletBackground.lock) {
        val context = applicationContext
        val prefs = WalletBackground.preferences(context)
        val expiry = inputData.getLong(WalletBackground.EXPIRY, 0)
        val delivered = prefs.getLong(WalletBackground.DELIVERED, 0)
        if (WalletBackground.deadline(prefs) != expiry || !ExpiryReminderPolicy.pending(
                prefs.getBoolean(WalletBackground.ENABLED, false), expiry,
                WalletBackground.permissionGranted(context), delivered,
            )) return@synchronized Result.success()
        val early = inputData.getBoolean(WalletBackground.EARLY, false)
        val now = System.currentTimeMillis()
        val mark = if (early) WalletBackground.EARLY_DELIVERED else WalletBackground.DELIVERED
        val previous = prefs.getLong(mark, 0)
        val finalAt = expiry - ExpiryReminderPolicy.DAY_MS
        if (early && (previous >= expiry || now >= finalAt)) return@synchronized Result.success()
        val due = if (early) prefs.getLong(WalletBackground.FIRST_AT, finalAt) else finalAt
        if (now < due) return@synchronized Result.retry()

        val launch = context.packageManager.getLaunchIntentForPackage(context.packageName)
            ?: return@synchronized Result.failure()
        launch.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        val pending = PendingIntent.getActivity(
            context, WalletBackground.NOTIFICATION_ID, launch,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        WalletBackground.createChannel(context)
        val text = if (expiry <= now) prefs.getString("expired", "Some coins may have expired. Open Arkade to check.")
            else prefs.getString("due", "Open Arkade to review your wallet renewal.")
        val notification = Notification.Builder(context, WalletBackground.CHANNEL)
            .setSmallIcon(R.drawable.ic_arkade_reminder)
            .setContentTitle(prefs.getString("title", "Wallet reminder"))
            .setContentText(text)
            .setCategory(Notification.CATEGORY_REMINDER)
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .setAutoCancel(true)
            .setContentIntent(pending)
            .build()

        // Persist before posting so a process restart cannot repeat an already attempted reminder.
        if (!prefs.edit().putLong(mark, expiry).commit()) return@synchronized Result.retry()
        try {
            WalletBackground.notificationManager(context).notify(WalletBackground.NOTIFICATION_ID, notification)
            Result.success()
        } catch (_: SecurityException) {
            prefs.edit().putLong(mark, previous).commit()
            Result.success()
        }
    }
}
