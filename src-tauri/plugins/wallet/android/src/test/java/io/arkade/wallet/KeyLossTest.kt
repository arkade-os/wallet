package io.arkade.wallet

import java.security.ProviderException
import java.security.UnrecoverableKeyException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Test

class KeyLossTest {
    @Test
    fun aFailureThatPassesIsNotALostKey() {
        var tries = 0
        assertEquals("secret", orKeyLost({}) { check(++tries > 1); "secret" })
    }

    @Test
    fun aKeyStoreThatDoesNotWorkIsNotALostKey() {
        val failure = ProviderException("busy")
        assertSame(failure, assertThrows(Exception::class.java) { orKeyLost<String>({ throw failure }) { throw UnrecoverableKeyException() } })
    }

    @Test
    fun aTemporaryProviderErrorNeverOffersToEraseTheWallet() {
        val failure = ProviderException("busy")
        assertSame(failure, assertThrows(Exception::class.java) { orKeyLost<String>({}) { throw failure } })
    }

    @Test
    fun aKeyIsLostWhenOnlyItsEntryFails() {
        assertEquals("KEY_LOST", assertThrows(CodedException::class.java) { orKeyLost<String>({}) { throw UnrecoverableKeyException() } }.code)
    }
}
