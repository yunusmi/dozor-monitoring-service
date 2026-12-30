package dev.dozor.core.storage

import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test
import java.security.GeneralSecurityException

/** A reversible, authenticated stand-in for Tink: XOR with a key, plus the AAD as a check suffix. */
class FakeSecretBox(private val key: Byte = 0x5A) : SecretBox {
    override fun encrypt(plain: ByteArray, aad: ByteArray): ByteArray =
        plain.map { (it.toInt() xor key.toInt()).toByte() }.toByteArray() + aad

    override fun decrypt(cipher: ByteArray, aad: ByteArray): ByteArray {
        if (cipher.size < aad.size || !cipher.copyOfRange(cipher.size - aad.size, cipher.size).contentEquals(aad)) {
            throw GeneralSecurityException("aad mismatch")
        }
        return cipher.copyOfRange(0, cipher.size - aad.size).map { (it.toInt() xor key.toInt()).toByte() }.toByteArray()
    }
}

class SessionCodecTest {
    @Test
    fun aSessionCopiedFromAnotherInstallationOrLegacyBuildCannotBeRead() {
        val box = FakeSecretBox()
        val a = SessionCodec(box, scope = "origin-a")
        val b = SessionCodec(box, scope = "origin-b")
        val raw = a.encode(session)
        assertEquals(session, a.decode(raw))
        assertNull(b.decode(raw))
        assertNull(a.decode(SessionCodec(box).encode(session)))
    }

    private val session = StoredSession("acc-secret", "ref-secret", 1_700_000_000_000, "u-1", "a@b.test", "Аня", "ru", "Europe/Moscow")

    @Test
    fun roundTripKeepsEveryField() {
        val codec = SessionCodec(FakeSecretBox())
        val back = codec.decode(codec.encode(session))
        assertEquals(session, back)
    }

    @Test
    fun theStoredTextDoesNotContainThePlainTokens() {
        val encoded = SessionCodec(FakeSecretBox()).encode(session)
        assertFalse(encoded.contains("acc-secret"))
        assertFalse(encoded.contains("ref-secret"))
        // base64 of the plain JSON must not be what we store either
        val plainB64 = java.util.Base64.getEncoder().encodeToString("acc-secret".toByteArray())
        assertFalse(encoded.contains(plainB64))
    }

    @Test
    fun aBlobEncryptedWithAnotherKeyDecodesToNull() {
        val encoded = SessionCodec(FakeSecretBox(0x11)).encode(session)
        assertNull(SessionCodec(FakeSecretBox(0x22)).decode(encoded))
    }

    @Test
    fun garbageAndEmptyDecodeToNull() {
        val codec = SessionCodec(FakeSecretBox())
        assertNull(codec.decode(null))
        assertNull(codec.decode(""))
        assertNull(codec.decode("not base64 !!!"))
        assertNull(codec.decode(java.util.Base64.getEncoder().encodeToString("short".toByteArray())))
    }

    @Test
    fun aBoxThatRefusesAnotherPurposeCannotReadItAsASession() {
        val box = FakeSecretBox()
        val other = java.util.Base64.getEncoder().encodeToString(box.encrypt("""{"x":1}""".toByteArray(), "other".toByteArray()))
        assertNull(SessionCodec(box).decode(other))
    }

    @Test
    fun toStringDoesNotLeakTokens() {
        val text = session.toString()
        assertFalse(text.contains("acc-secret"))
        assertFalse(text.contains("ref-secret"))
        assertFalse(text.contains("a@b.test"))
    }

    @Test
    fun inMemoryStoreWritesReadsAndClears() = runBlocking {
        val store: TokenStore = InMemoryTokenStore()
        assertNull(store.read())
        store.write(session)
        assertNotNull(store.read())
        assertEquals("u-1", store.read()?.userId)
        store.clear()
        assertNull(store.read())
    }
}
