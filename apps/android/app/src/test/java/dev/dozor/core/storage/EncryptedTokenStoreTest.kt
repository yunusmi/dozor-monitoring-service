package dev.dozor.core.storage

import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File
import java.security.GeneralSecurityException

class EncryptedTokenStoreTest {
    private val job = Job()
    private val dir = File.createTempFile("dozor-ds", "").apply { delete(); mkdirs() }
    private val file = File(dir, "session.preferences_pb")
    private val session = StoredSession("acc-secret", "ref-secret", 1L, "u-1", "a@b.test", region = "eu")

    // one DataStore per file: two live instances on the same file are an error
    private val dataStore = PreferenceDataStoreFactory.create(scope = CoroutineScope(Dispatchers.IO + job), produceFile = { file })

    private fun store(box: SecretBox) = EncryptedTokenStore(dataStore, SessionCodec(box))

    @After
    fun cleanup() {
        job.cancel()
        dir.deleteRecursively()
    }

    @Test
    fun roundTripsThroughDataStoreAndKeepsTheRegion() = runBlocking {
        val s = store(FakeSecretBox())
        s.write(session)
        assertEquals(session, s.read())
        assertEquals("eu", s.read()?.region)
        s.clear()
        assertNull(s.read())
    }

    @Test
    fun theFileOnDiskHoldsNoPlainToken() = runBlocking {
        store(FakeSecretBox()).write(session)
        val bytes = file.readBytes().toString(Charsets.ISO_8859_1)
        assertFalse(bytes.contains("acc-secret"))
        assertFalse(bytes.contains("ref-secret"))
    }

    @Test
    fun aBlobFromALostKeyReadsAsSignedOutAndIsDropped() = runBlocking {
        store(FakeSecretBox(0x11)).write(session)
        val afterKeyLoss = store(FakeSecretBox(0x22))
        assertNull(afterKeyLoss.read())
        // the dead blob was removed: even the old key finds nothing now
        assertNull(store(FakeSecretBox(0x11)).read())
    }

    @Test
    fun aBoxThatCannotBeBuiltTwiceFailsClosedAndNothingIsStoredInTheClear() {
        val broken = ResilientSecretBox(build = { throw GeneralSecurityException("keystore gone") }, reset = {})
        try {
            runBlocking { store(broken).write(session) }
            fail("must not store without a working box")
        } catch (e: Exception) {
            // expected
        }
        assertTrue(!file.exists() || !file.readBytes().toString(Charsets.ISO_8859_1).contains("acc-secret"))
    }
}
