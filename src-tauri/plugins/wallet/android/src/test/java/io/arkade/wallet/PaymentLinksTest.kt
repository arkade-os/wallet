package io.arkade.wallet

import android.content.ComponentName
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Bundle
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf

@RunWith(RobolectricTestRunner::class)
class PaymentLinksTest {
    private val context = RuntimeEnvironment.getApplication()

    private fun open(url: String, flags: Int = 0): PaymentLinkActivity {
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).setFlags(flags)
        return Robolectric.buildActivity(PaymentLinkActivity::class.java, intent).create().get()
    }

    @Before
    fun empty() {
        PaymentLinks.take()
    }

    @Test
    fun theLinkActivityTakesEveryWalletScheme() {
        for (url in listOf("bitcoin:bc1test", "lightning:lnbc1test", "arkade://send?to=test", "web+arkade://connect?app=test")) {
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).addCategory(Intent.CATEGORY_BROWSABLE)
            val found = context.packageManager.resolveActivity(intent, PackageManager.MATCH_DEFAULT_ONLY)
            assertEquals(url, PaymentLinkActivity::class.java.name, found?.activityInfo?.name)
        }
    }

    @Test
    fun aLinkOpensTheWalletAndIsHandedOutOnce() {
        val main = ComponentName(context, "Main")
        shadowOf(context.packageManager).addActivityIfNotPresent(main)
        shadowOf(context.packageManager)
            .addIntentFilterForActivity(main, IntentFilter(Intent.ACTION_MAIN).apply { addCategory(Intent.CATEGORY_LAUNCHER) })
        val activity = open("bitcoin:first")
        assertEquals(main, shadowOf(activity).nextStartedActivity.component)
        assertTrue(activity.isFinishing)
        assertEquals(listOf("bitcoin:first"), PaymentLinks.take())
        assertEquals(emptyList<String>(), PaymentLinks.take())
    }

    @Test
    fun theFirstAndTheNewestLinkWait() {
        for (url in listOf("bitcoin:first", "bitcoin:second", "https://example.com", "bitcoin:third")) open(url)
        assertEquals(listOf("bitcoin:first", "bitcoin:third"), PaymentLinks.take())
    }

    @Test
    fun restoringAnActivityDoesNotBringAnOldLinkBack() {
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse("bitcoin:old"))
        Robolectric.buildActivity(PaymentLinkActivity::class.java, intent).create(Bundle())
        assertEquals(emptyList<String>(), PaymentLinks.take())
    }

    @Test
    fun recentsDoesNotBringAnOldLinkBack() {
        open("bitcoin:old", Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY)
        assertEquals(emptyList<String>(), PaymentLinks.take())
    }
}
