package dev.dozor.core.company

import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import kotlinx.coroutines.delay

/**
 * `GET /me/orgs` and `GET /orgs/{org}/members` of the `demo` flavor and the unit tests. Two companies by default, so the picker of
 * T-394 can be seen in demoDebug; the people are the ones of the fake on-call schedule (`u-1` is the first demo account).
 * The other fakes do not look at the company: switching shows the same demo data (a demo has one data set).
 */
class FakeCompanySource(
    private val latencyMillis: Long = 0,
    initial: List<Company> = DEFAULT_COMPANIES,
) : CompanySource {

    /** Test hook: the companies the "server" lists now (remove one to simulate a lost membership). */
    @Volatile
    var companies: List<Company> = initial

    /** Test hook: while true every call fails like a lost connection. */
    @Volatile
    var offline = false

    /** How many times each call reached the "server". */
    @Volatile
    var companyReads = 0
        private set

    @Volatile
    var memberReads = 0
        private set

    override suspend fun companies(): CompanyList {
        if (latencyMillis > 0) delay(latencyMillis)
        if (offline) throw ApiException(ApiErrorCode.NETWORK)
        companyReads += 1
        return CompanyList(companies, truncated = false)
    }

    override suspend fun members(companyId: String): List<CompanyMember> {
        if (latencyMillis > 0) delay(latencyMillis)
        if (offline) throw ApiException(ApiErrorCode.NETWORK)
        memberReads += 1
        // A company the person is not in is "not found" (never "forbidden"), as the API answers it.
        if (companies.none { it.id == companyId }) throw ApiException(ApiErrorCode.NOT_FOUND, 404)
        return DEFAULT_MEMBERS
    }

    companion object {
        // Every environment for both, so the M4 actions ("Проверить сейчас", "Тишина 1 ч") can be seen in demoDebug.
        val DEFAULT_COMPANIES = listOf(
            Company("11111111-1111-4111-8111-111111111111", "Acme", "acme", "Europe/Moscow", CompanyRole.ENGINEER, EnvScope.All),
            Company("22222222-2222-4222-8222-222222222222", "CompanyApp", "companyapp", "Europe/Moscow", CompanyRole.ADMIN, EnvScope.All),
        )

        val DEFAULT_MEMBERS = listOf(
            CompanyMember("u-1", "Anna K.", "anna@acme.test"),
            CompanyMember("u-2", "Boris L.", "boris@acme.test"),
            CompanyMember("u-3", "Igor S.", "igor@acme.test"),
        )
    }
}
