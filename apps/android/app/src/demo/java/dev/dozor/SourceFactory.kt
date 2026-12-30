package dev.dozor

import android.content.Context
import dev.dozor.auth.AuthSource
import dev.dozor.auth.FakeAuthSource
import dev.dozor.core.api.ApiClient
import dev.dozor.core.api.ApiUser
import dev.dozor.core.company.CompanySource
import dev.dozor.core.company.FakeCompanySource
import dev.dozor.core.company.MemberDirectory
import dev.dozor.oncall.FakeOnCallSource
import dev.dozor.oncall.OnCallSource
import dev.dozor.profile.FakeProfileSource
import dev.dozor.profile.ProfileMe
import dev.dozor.profile.ProfileSource
import dev.dozor.profile.toProfile
import dev.dozor.services.FakeServicesSource
import dev.dozor.services.ServicesSource
import dev.dozor.incidents.IncidentsSource
import dev.dozor.incidents.FakeIncidentsSource
import dev.dozor.core.storage.InMemoryTokenStore
import dev.dozor.core.storage.TokenStore

/** `demo` flavor: fake backend, in-memory tokens. No network, no Keystore. The `live` flavor has its own copy of this file. */
object SourceFactory {
    const val IS_DEMO = true

    fun tokenStore(context: Context, suffix: String): TokenStore = InMemoryTokenStore()

    fun incidentsSource(api: ApiClient): IncidentsSource = FakeIncidentsSource(clock = System::currentTimeMillis, latencyMillis = 300)

    fun servicesSource(api: ApiClient): ServicesSource = FakeServicesSource(latencyMillis = 300)

    /** The fake has its own names; [members] is used by the live flavor only. */
    fun onCallSource(api: ApiClient, members: MemberDirectory): OnCallSource = FakeOnCallSource(clock = System::currentTimeMillis, latencyMillis = 300)

    fun companySource(api: ApiClient): CompanySource = FakeCompanySource(latencyMillis = 300)

    /** [currentUser] is the signed-in person; the fake starts from it. */
    fun profileSource(api: ApiClient, currentUser: () -> ApiUser?): ProfileSource =
        FakeProfileSource(initial = { currentUser()?.toProfile() ?: ProfileMe("u-1", "anna@acme.test", null, "ru", "Europe/Moscow", false) }, latencyMillis = 300)

    fun authSource(api: ApiClient): AuthSource = FakeAuthSource(latencyMillis = 400)
}
