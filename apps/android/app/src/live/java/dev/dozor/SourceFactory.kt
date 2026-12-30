package dev.dozor

import android.content.Context
import dev.dozor.auth.AuthSource
import dev.dozor.auth.HttpAuthSource
import dev.dozor.core.api.ApiClient
import dev.dozor.core.api.ApiUser
import dev.dozor.core.company.CompanySource
import dev.dozor.core.company.HttpCompanySource
import dev.dozor.core.company.MemberDirectory
import dev.dozor.oncall.HttpOnCallSource
import dev.dozor.oncall.OnCallSource
import dev.dozor.profile.HttpProfileSource
import dev.dozor.profile.ProfileSource
import dev.dozor.services.HttpServicesSource
import dev.dozor.services.ServicesSource
import dev.dozor.incidents.IncidentsSource
import dev.dozor.incidents.HttpIncidentsSource
import dev.dozor.core.storage.EncryptedTokenStore
import dev.dozor.core.storage.TokenStore

/** `live` flavor: the real backend and Keystore-encrypted tokens. No demo code exists in this flavor. */
object SourceFactory {
    const val IS_DEMO = false

    fun tokenStore(context: Context, suffix: String): TokenStore = EncryptedTokenStore.create(context, suffix)

    fun incidentsSource(api: ApiClient): IncidentsSource = HttpIncidentsSource(api)

    fun servicesSource(api: ApiClient): ServicesSource = HttpServicesSource(api)

    fun onCallSource(api: ApiClient, members: MemberDirectory): OnCallSource = HttpOnCallSource(api, members::names)

    fun companySource(api: ApiClient): CompanySource = HttpCompanySource(api)

    fun profileSource(api: ApiClient, currentUser: () -> ApiUser?): ProfileSource = HttpProfileSource(api)

    fun authSource(api: ApiClient): AuthSource = HttpAuthSource(api)
}
