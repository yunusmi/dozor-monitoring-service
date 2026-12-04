package dev.dozor

import android.content.Context
import dev.dozor.auth.AuthSource
import dev.dozor.auth.HttpAuthSource
import dev.dozor.core.api.ApiClient
import dev.dozor.incidents.IncidentsSource
import dev.dozor.incidents.HttpIncidentsSource
import dev.dozor.core.storage.EncryptedTokenStore
import dev.dozor.core.storage.TokenStore

/** `live` flavor: the real backend and Keystore-encrypted tokens. No demo code exists in this flavor. */
object SourceFactory {
    const val IS_DEMO = false

    fun tokenStore(context: Context): TokenStore = EncryptedTokenStore.create(context)

    fun incidentsSource(api: ApiClient): IncidentsSource = HttpIncidentsSource(api)

    fun authSource(api: ApiClient): AuthSource = HttpAuthSource(api)
}
