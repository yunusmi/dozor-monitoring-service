package dev.dozor.core.storage

import android.content.Context
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStoreFile
import com.google.crypto.tink.Aead
import com.google.crypto.tink.KeyTemplates
import com.google.crypto.tink.RegistryConfiguration
import com.google.crypto.tink.aead.AeadConfig
import com.google.crypto.tink.integration.android.AndroidKeysetManager
import kotlinx.coroutines.flow.first

/**
 * Tink AES-256-GCM. The keyset lives in a private SharedPreferences file and is itself encrypted by a master key that
 * never leaves the Android Keystore (`android-keystore://`). Backups are off in the manifest, so the keyset is never
 * restored onto a device whose Keystore lacks the master key.
 */
class TinkSecretBox(private val context: Context) : SecretBox {
    private val aead: Aead by lazy {
        AeadConfig.register()
        val handle = AndroidKeysetManager.Builder()
            .withSharedPref(context, KEYSET_NAME, KEYSET_PREFS)
            .withKeyTemplate(KeyTemplates.get("AES256_GCM"))
            .withMasterKeyUri(MASTER_KEY_URI)
            .build()
            .keysetHandle
        handle.getPrimitive(RegistryConfiguration.get(), Aead::class.java)
    }

    override fun encrypt(plain: ByteArray, aad: ByteArray): ByteArray = aead.encrypt(plain, aad)
    override fun decrypt(cipher: ByteArray, aad: ByteArray): ByteArray = aead.decrypt(cipher, aad)

    private companion object {
        const val KEYSET_NAME = "dozor_session_keyset"
        const val KEYSET_PREFS = "dozor_session_keyset_prefs"
        const val MASTER_KEY_URI = "android-keystore://dozor_session_master_key"
    }
}

/** [TokenStore] over DataStore Preferences; the value is the encrypted [SessionCodec] string. */
class EncryptedTokenStore(
    private val dataStore: DataStore<Preferences>,
    private val codec: SessionCodec,
) : TokenStore {

    override suspend fun read(): StoredSession? {
        val raw = dataStore.data.first()[KEY]
        val session = codec.decode(raw)
        if (raw != null && session == null) clear() // unreadable blob: drop it so it is not retried forever
        return session
    }

    override suspend fun write(session: StoredSession) {
        val encoded = codec.encode(session)
        dataStore.edit { it[KEY] = encoded }
    }

    override suspend fun clear() {
        dataStore.edit { it.remove(KEY) }
    }

    companion object {
        private val KEY = stringPreferencesKey("session")

        /** One instance per process: call once from the Application. */
        fun create(context: Context): EncryptedTokenStore {
            val app = context.applicationContext
            val store = PreferenceDataStoreFactory.create(produceFile = { app.preferencesDataStoreFile("dozor_session") })
            return EncryptedTokenStore(store, SessionCodec(TinkSecretBox(app)))
        }
    }
}
