package io.arkade.wallet

import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.net.Uri
import android.os.Bundle
import java.io.ByteArrayOutputStream
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf

@RunWith(RobolectricTestRunner::class)
class BackupFileTest {
    class Folder : ContentProvider() {
        var deleted = false
        override fun call(method: String, arg: String?, extras: Bundle?): Bundle {
            if (method == "android:deleteDocument") deleted = true
            return Bundle()
        }
        override fun onCreate() = true
        override fun getType(uri: Uri): String? = null
        override fun insert(uri: Uri, values: ContentValues?): Uri? = null
        override fun delete(uri: Uri, selection: String?, args: Array<String>?) = 0
        override fun update(uri: Uri, values: ContentValues?, selection: String?, args: Array<String>?) = 0
        override fun query(uri: Uri, columns: Array<String>?, selection: String?, args: Array<String>?, order: String?): Cursor? = null
    }

    private val uri = Uri.parse("content://folder/document/backup")
    private val folder = Robolectric.setupContentProvider(Folder::class.java, "folder")
    private val resolver = RuntimeEnvironment.getApplication().contentResolver
    private var file = ByteArray(0)

    @Before
    fun serveTheFile() = shadowOf(resolver).registerInputStreamSupplier(uri) { file.inputStream() }

    private fun onWrite(keep: (ByteArray) -> ByteArray) = shadowOf(resolver).registerOutputStreamSupplier(uri) {
        object : ByteArrayOutputStream() {
            override fun close() {
                file = keep(toByteArray())
            }
        }
    }

    private fun write() = BackupFile.write(resolver, uri, "backup".toByteArray())

    @Test
    fun aSavedFileIsReadBack() {
        onWrite { it }
        write()
        assertEquals("backup", BackupFile.read(resolver, uri))
        assertFalse(folder.deleted)
    }

    @Test
    fun aDamagedFileIsDeleted() {
        onWrite { it.copyOf(3) }
        assertEquals("WRITE_FAILED", assertThrows(CodedException::class.java, ::write).code)
        assertTrue(folder.deleted)
    }

    @Test
    fun anOlderBackupStaysIfItCannotBeReplaced() {
        shadowOf(resolver).registerOutputStreamSupplier(uri) { error("offline") }
        file = "older".toByteArray()
        assertThrows(CodedException::class.java, ::write)
        assertFalse(folder.deleted)
        file = ByteArray(0)
        assertThrows(CodedException::class.java, ::write)
        assertTrue(folder.deleted)
    }

    @Test
    fun aFileMustBeUtf8() {
        file = byteArrayOf(0xc0.toByte(), 0xaf.toByte())
        assertEquals("INVALID_FILE", assertThrows(CodedException::class.java) { BackupFile.read(resolver, uri) }.code)
    }
}
