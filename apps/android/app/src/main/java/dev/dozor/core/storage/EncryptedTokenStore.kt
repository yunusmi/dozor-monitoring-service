package dev.dozor.core.storage

import android.content.Context
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStoreFile
import com.google.crypto.tink.Aead
import com.google.crypto.tink.KeyTemplates
import com.google.crypto.tink.RegistryConfiguration
import com.google.crypto.tink.aead.AeadConfig
import com.google.crypto.tink.integration.android.AndroidKeysetManager
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withContext
import java.security.KeyStore

/**
 * Tink AES-256-GCM. The keyset lives in a private SharedPreferences file and is itself encrypted by a master key that
 * never leaves the Android Keystore (`android-keystore://`). Backups are off in the manifest, so the keyset is never
 * restored onto a device whose Keystore lacks the master key.
 *
 * Fail closed: the keyset is never stored in the clear. minSdk is 26, and AndroidKeysetManager only falls back to a
 * plain keyset below API 23 or when no master key URI is given; this class sets one, and additionally refuses to run
 * unless the Keystore really holds the master key after the keyset was built. If the keyset cannot be built (a lost or
 * invalidated Keystore key, a corrupted prefs file), [create] wipes both and builds a fresh one once: the old blob is then
 * unreadable and dropped by [EncryptedTokenStore], so the user signs in again and sign-in keeps working.
 * A second failure throws: tokens are then not stored at all.
 */
object TinkSecretBox {
    private const val KEYSET_NAME = "dozor_session_keyset"
    private const val KEYSET_PREFS = "dozor_session_keyset_prefs"
    private const val MASTER_KEY_ALIAS = "dozor_session_master_key"
    private const val MASTER_KEY_URI = "android-keystore://" + MASTER_KEY_ALIAS

    fun create(context: Context): SecretBox {
        val app = context.applicationContext
        return ResilientSecretBox(
            build = { AeadBox(buildAead(app)) },
            reset = { resetKeyMaterial(app) },
        )
    }

    private fun buildAead(context: Context): Aead {
        AeadConfig.register()
        val handle = AndroidKeysetManager.Builder()
            .withSharedPref(context, KEYSET_NAME, KEYSET_PREFS)
            .withKeyTemplate(KeyTemplates.get("AES256_GCM"))
            .withMasterKeyUri(MASTER_KEY_URI)
            .build()
            .keysetHandle
        check(keystore().containsAlias(MASTER_KEY_ALIAS)) { "Keystore master key missing: refusing a keyset without it" }
        return handle.getPrimitive(RegistryConfiguration.get(), Aead::class.java)
    }

    private fun resetKeyMaterial(context: Context) {
        context.deleteSharedPreferences(KEYSET_PREFS)
        try {
            val ks = keystore()
            if (ks.containsAlias(MASTER_KEY_ALIAS)) ks.deleteEntry(MASTER_KEY_ALIAS)
        } catch (e: Exception) {
            // The rebuild below fails closed if the alias is still unusable.
        }
    }

    private fun keystore(): KeyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    private class AeadBox(private val aead: Aead) : SecretBox {
        override fun encrypt(plain: ByteArray, aad: ByteArray): ByteArray = aead.encrypt(plain, aad)
        override fun decrypt(cipher: ByteArray, aad: ByteArray): ByteArray = aead.decrypt(cipher, aad)
    }
}

/** [TokenStore] over DataStore Preferences; the value is the encrypted [SessionCodec] string. All work runs off the main thread. */
class EncryptedTokenStore(
    private val dataStore: DataStore<Preferences>,
    private val codec: SessionCodec,
    private val key: Preferences.Key<String> = stringPreferencesKey("session"),
) : TokenStore {

    override suspend fun read(): StoredSession? = withContext(Dispatchers.IO) {
        val raw = dataStore.data.first()[key]
        val session = codec.decode(raw)
        if (raw != null && session == null) clear() // unreadable blob: drop it so it is not retried forever
        session
    }

    override suspend fun write(session: StoredSession) = withContext(Dispatchers.IO) {
        val encoded = codec.encode(session)
        dataStore.edit { it[key] = encoded }
        Unit
    }

    override suspend fun clear() = withContext(Dispatchers.IO) {
        dataStore.edit { it.remove(key) }
        Unit
    }

    companion object {
        private var store: DataStore<Preferences>? = null

        /** Android permits only one DataStore instance per file, including after server switches. */
        @Synchronized
        fun create(context: Context, suffix: String): EncryptedTokenStore {
            val app = context.applicationContext
            val shared = store ?: PreferenceDataStoreFactory.create(produceFile = { app.preferencesDataStoreFile("dozor_session") }).also { store = it }
            return EncryptedTokenStore(shared, SessionCodec(TinkSecretBox.create(app), scope = suffix), stringPreferencesKey("session$suffix"))
        }
    }
}
