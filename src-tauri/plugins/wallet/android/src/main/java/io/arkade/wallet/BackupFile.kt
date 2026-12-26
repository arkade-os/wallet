package io.arkade.wallet

import android.content.ContentResolver
import android.net.Uri
import android.os.SystemClock
import android.provider.DocumentsContract
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.nio.charset.CodingErrorAction
import java.nio.charset.StandardCharsets

internal object BackupFile {
    private const val MAX_BYTES = 32 * 1024 * 1024

    fun write(resolver: ContentResolver, uri: Uri, contents: ByteArray) {
        var opened = false
        try {
            checkNotNull(resolver.openOutputStream(uri, "wt")).use { output ->
                opened = true
                output.write(contents)
            }
            check(isSaved(resolver, uri, contents))
        } catch (error: Exception) {
            try {
                // The user may have picked an older backup. It is still complete if it never opened.
                if (opened || resolver.openInputStream(uri)?.use { it.read() } == -1) DocumentsContract.deleteDocument(resolver, uri)
            } catch (_: Exception) {
            }
            throw CodedException("WRITE_FAILED", error)
        }
    }

    /** A cloud folder takes over the file after it is closed, so the first reads may still miss it. */
    private fun isSaved(resolver: ContentResolver, uri: Uri, contents: ByteArray): Boolean {
        repeat(10) {
            try {
                val same = resolver.openInputStream(uri)?.buffered()?.use { saved ->
                    contents.all { saved.read() == (it.toInt() and 0xff) } && saved.read() < 0
                }
                if (same == true) return true
            } catch (_: Exception) {
            }
            SystemClock.sleep(500)
        }
        return false
    }

    fun read(resolver: ContentResolver, uri: Uri): String {
        val content = ByteArrayOutputStream()
        checkNotNull(resolver.openInputStream(uri)).use { input ->
            val buffer = ByteArray(8192)
            while (true) {
                val count = input.read(buffer)
                if (count < 0) break
                if (content.size() + count > MAX_BYTES) throw CodedException("INVALID_FILE")
                content.write(buffer, 0, count)
            }
        }
        try {
            return StandardCharsets.UTF_8.newDecoder()
                .onMalformedInput(CodingErrorAction.REPORT).onUnmappableCharacter(CodingErrorAction.REPORT)
                .decode(ByteBuffer.wrap(content.toByteArray())).toString()
        } catch (error: CharacterCodingException) {
            throw CodedException("INVALID_FILE", error)
        }
    }
}
