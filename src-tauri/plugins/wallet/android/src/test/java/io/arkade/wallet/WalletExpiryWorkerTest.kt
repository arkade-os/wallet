package io.arkade.wallet

import android.Manifest
import android.content.ComponentName
import android.content.Intent
import android.content.IntentFilter
import androidx.work.ListenableWorker.Result
import androidx.work.testing.TestWorkerBuilder
import androidx.work.workDataOf
import java.util.concurrent.Executor
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf

@RunWith(RobolectricTestRunner::class)
class WalletExpiryWorkerTest {
    private val context = RuntimeEnvironment.getApplication()
    private val manager = WalletBackground.notificationManager(context)
    private val preferences = WalletBackground.preferences(context)
    private var now = 0L
    private val day = ExpiryReminderPolicy.DAY_MS

    @Before
    fun prepare() {
        android.os.SystemClock.setCurrentTimeMillis(1_800_000_000_000L)
        now = System.currentTimeMillis()
        val main = ComponentName(context, "Main")
        shadowOf(context.packageManager).addActivityIfNotPresent(main)
        shadowOf(context.packageManager)
            .addIntentFilterForActivity(main, IntentFilter(Intent.ACTION_MAIN).apply { addCategory(Intent.CATEGORY_LAUNCHER) })
        shadowOf(context).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
        shadowOf(manager).setNotificationsEnabled(true)
        preferences.edit().clear().putBoolean(WalletBackground.ENABLED, true)
            .putLong(WalletBackground.EXPIRY, now - 1).putString("expired", "Check now").commit()
    }

    private fun runWorker(expiry: Long = now - 1, early: Boolean = false) =
        TestWorkerBuilder<WalletExpiryWorker>(
            context, Executor { it.run() },
            inputData = workDataOf(WalletBackground.EXPIRY to expiry, WalletBackground.EARLY to early),
        ).build().doWork()

    @Test
    fun delayedWorkerPostsTheExpiredMessageOnce() {
        assertEquals(Result.success(), runWorker())
        val notification = manager.activeNotifications.single().notification
        assertEquals("Check now", notification.extras.getCharSequence(android.app.Notification.EXTRA_TEXT))
        assertEquals(now - 1, preferences.getLong(WalletBackground.DELIVERED, 0))
        manager.cancelAll()
        assertEquals(Result.success(), runWorker())
        assertTrue(manager.activeNotifications.isEmpty())
    }

    @Test
    fun firstAndFinalStagesHaveSeparateReceipts() {
        val expiry = now + 3 * day
        preferences.edit().putLong(WalletBackground.EXPIRY, expiry).putLong(WalletBackground.FIRST_AT, now - 1).commit()
        assertEquals(Result.retry(), runWorker(expiry))
        assertEquals(Result.success(), runWorker(expiry, early = true))
        assertEquals(1, manager.activeNotifications.size)
        manager.cancelAll()
        assertEquals(Result.success(), runWorker(expiry, early = true))
        assertTrue(manager.activeNotifications.isEmpty())
        assertEquals(0L, preferences.getLong(WalletBackground.DELIVERED, 0))
    }

    @Test
    fun lastDayReminderCanFollowAnEarlyReminder() {
        val expiry = now + day / 2
        preferences.edit().putLong(WalletBackground.EXPIRY, expiry)
            .putLong(WalletBackground.EARLY_DELIVERED, expiry).commit()
        assertEquals(Result.success(), runWorker(expiry))
        assertEquals(1, manager.activeNotifications.size)
        assertEquals(expiry, preferences.getLong(WalletBackground.DELIVERED, 0))
    }

    @Test
    fun staleDisabledOrBlockedWorkDoesNotConsumeTheDeadline() {
        assertEquals(Result.success(), runWorker(now - 2))
        preferences.edit().putBoolean(WalletBackground.ENABLED, false).commit()
        assertEquals(Result.success(), runWorker())
        preferences.edit().putBoolean(WalletBackground.ENABLED, true).commit()
        shadowOf(manager).setNotificationsEnabled(false)
        assertEquals(Result.success(), runWorker())
        assertFalse(preferences.contains(WalletBackground.DELIVERED))
        assertTrue(manager.activeNotifications.isEmpty())
    }
}
