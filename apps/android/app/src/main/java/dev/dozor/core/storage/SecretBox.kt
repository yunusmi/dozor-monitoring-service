package dev.dozor.core.storage

import java.util.Base64

/** Authenticated encryption of small blobs. The production implementation is Tink AES-256-GCM under an Android Keystore key. */
interface SecretBox {
    /** [aad] binds the ciphertext to its purpose: it is not secret but must be the same at decrypt. */
    fun encrypt(plain: ByteArray, aad: ByteArray): ByteArray

    /** Throws on a wrong key, wrong [aad] or tampering. */
    fun decrypt(cipher: ByteArray, aad: ByteArray): ByteArray
}

/**
 * Session <-> opaque string for DataStore. Pure over a [SecretBox], so it is unit-tested with a fake box.
 * A blob that cannot be decrypted (key lost after a restore or a lock-screen reset, tampering) decodes to null:
 * the user simply signs in again.
 */
class SessionCodec(
    private val box: SecretBox,
    private val json: kotlinx.serialization.json.Json = kotlinx.serialization.json.Json { ignoreUnknownKeys = true },
) {
    fun encode(session: StoredSession): String {
        val plain = json.encodeToString(StoredSession.serializer(), session).toByteArray(Charsets.UTF_8)
        return Base64.getEncoder().encodeToString(box.encrypt(plain, AAD))
    }

    fun decode(text: String?): StoredSession? {
        if (text.isNullOrEmpty()) return null
        return try {
            val plain = box.decrypt(Base64.getDecoder().decode(text), AAD)
            json.decodeFromString(StoredSession.serializer(), String(plain, Charsets.UTF_8))
        } catch (e: Exception) {
            null
        }
    }

    private companion object {
        val AAD = "dozor.session.v1".toByteArray(Charsets.UTF_8)
    }
}

/**
 * Builds the real box lazily. If building fails (the Keystore key was lost or invalidated, the keyset file is corrupt)
 * it calls [reset] to wipe the old key material and builds once more (a second failure resets again before it propagates). Whatever was encrypted before is then unreadable,
 * which the store treats as "signed out". A second failure propagates: nothing is ever stored unencrypted.
 */
class ResilientSecretBox(
    private val build: () -> SecretBox,
    private val reset: () -> Unit,
) : SecretBox {
    private val box: SecretBox by lazy {
        try {
            build()
        } catch (e: Exception) {
            reset()
            try {
                build()
            } catch (second: Exception) {
                // Leave no half-built key material behind: the next attempt (a later call) starts from scratch.
                try {
                    reset()
                } catch (ignored: Exception) {
                    // the second failure is the one worth reporting
                }
                throw second
            }
        }
    }

    override fun encrypt(plain: ByteArray, aad: ByteArray): ByteArray = box.encrypt(plain, aad)
    override fun decrypt(cipher: ByteArray, aad: ByteArray): ByteArray = box.decrypt(cipher, aad)
}
