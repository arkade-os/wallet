package io.arkade.wallet

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import android.util.Base64
import java.nio.charset.StandardCharsets
import java.security.KeyStore
import java.security.UnrecoverableKeyException
import javax.crypto.AEADBadTagException
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey

class AndroidSecretVault(context: Context) {
    private val preferences = context.getSharedPreferences("arkade_wallet_vault", Context.MODE_PRIVATE)
    private val alias = "io.arkade.wallet.vault.v1"

    private fun keyStore() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    private fun <T> withKey(name: String, operation: (SecretKey) -> T): T = orKeyLost({
        val probe = "$alias.probe"
        try {
            VaultCodec.encrypt(newKey(probe), name, ByteArray(1))
        } finally {
            keyStore().deleteEntry(probe)
        }
    }) {
        val key = keyStore().getKey(alias, null) as? SecretKey ?: throw UnrecoverableKeyException()
        operation(key)
    }

    private fun newKey(alias: String): SecretKey {
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        generator.init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .setRandomizedEncryptionRequired(true)
            .build())
        return generator.generateKey()
    }

    @Synchronized
    fun get(name: String): String? {
        WalletPolicy.requireSecretKey(name)
        val stored = preferences.getString(name, null) ?: return null
        val plaintext = withKey(name) { VaultCodec.decrypt(it, name, Base64.decode(stored, Base64.NO_WRAP)) }
        return try {
            String(plaintext, StandardCharsets.UTF_8).also { WalletPolicy.requireSecretValue(it) }
        } finally {
            plaintext.fill(0)
        }
    }

    @Synchronized
    fun set(name: String, value: String) {
        WalletPolicy.requireSecretKey(name)
        WalletPolicy.requireSecretValue(value)
        val plaintext = value.toByteArray(StandardCharsets.UTF_8)
        val blob = try {
            // Nothing depends on the key of an empty vault, and a new key also replaces a broken one.
            if (preferences.all.isEmpty()) VaultCodec.encrypt(newKey(alias), name, plaintext)
            else withKey(name) { VaultCodec.encrypt(it, name, plaintext) }
        } finally {
            plaintext.fill(0)
        }
        check(preferences.edit().putString(name, Base64.encodeToString(blob, Base64.NO_WRAP)).commit()) {
            "Secure storage write failed"
        }
    }

    @Synchronized
    fun remove(name: String) {
        WalletPolicy.requireSecretKey(name)
        check(preferences.edit().remove(name).commit()) { "Secure storage removal failed" }
    }
}

/**
 * The key store of some phones fails for a moment, or does not answer at all. A key counts as lost
 * only if its entry fails twice while the proof in between shows that other keys work.
 */
internal fun <T> orKeyLost(proof: () -> Unit, operation: () -> T): T = try {
    operation()
} catch (_: Exception) {
    proof()
    try {
        operation()
    } catch (error: Exception) {
        when (error) {
            is UnrecoverableKeyException, is KeyPermanentlyInvalidatedException, is AEADBadTagException ->
                throw CodedException("KEY_LOST", error)
            else -> throw error
        }
    }
}
