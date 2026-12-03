package dev.dozor

import android.content.Context
import dev.dozor.auth.AuthSource
import dev.dozor.auth.FakeAuthSource
import dev.dozor.core.api.ApiClient
import dev.dozor.incidents.IncidentsSource
import dev.dozor.incidents.FakeIncidentsSource
import dev.dozor.core.storage.InMemoryTokenStore
import dev.dozor.core.storage.TokenStore

/** `demo` flavor: fake backend, in-memory tokens. No network, no Keystore. The `live` flavor has its own copy of this file. */
object SourceFactory {
    const val IS_DEMO = true

    fun tokenStore(context: Context): TokenStore = InMemoryTokenStore()

    fun incidentsSource(api: ApiClient): IncidentsSource = FakeIncidentsSource(clock = System::currentTimeMillis, latencyMillis = 300)

    fun authSource(api: ApiClient): AuthSource = FakeAuthSource(latencyMillis = 400)
}
