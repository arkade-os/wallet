package io.arkade.wallet;

import org.junit.Test;
import static org.junit.Assert.*;

public class WalletPolicyTest {
    @Test
    public void externalIntentsAreDataFromAnAllowlistedScheme() {
        for (String url : new String[] {"bitcoin:bc1qexample?amount=1", "lightning:lnbcexample", "web+arkade://connect?callback=https%3A%2F%2Fexample.com", "arkade://send?request=bitcoin%3Abc1example"}) {
            assertTrue(url, WalletPolicy.allowedIntent(url));
        }
        for (String url : new String[] {"javascript:alert(1)", "file:///etc/passwd", "intent://send", "https://arkade.money/?action=send", "arkade://user@send", "web+arkade://unknown", "bitcoin:", "bitcoin:abc%00", "lightning:abc\n", "bitcoin:" + "x".repeat(6000)}) {
            assertFalse(url, WalletPolicy.allowedIntent(url));
        }
    }
}
