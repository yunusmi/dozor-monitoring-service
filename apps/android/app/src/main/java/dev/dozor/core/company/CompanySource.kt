package dev.dozor.core.company

import dev.dozor.core.api.ApiClient
import dev.dozor.core.api.ApiPaths
import kotlinx.serialization.builtins.ListSerializer

/**
 * The companies of the signed-in person and the people of one company. Implementations: [HttpCompanySource] and, in the `demo`
 * flavor only, `FakeCompanySource`. Every failure is an [dev.dozor.core.api.ApiException].
 */
interface CompanySource {
    /** `GET /me/orgs` (an account route: no `X-Dozor-Org`). */
    suspend fun companies(): CompanyList

    /** `GET /orgs/{org}/members` (the path names the company: no `X-Dozor-Org`). Any member may read it (role viewer). */
    suspend fun members(companyId: String): List<CompanyMember>
}

class HttpCompanySource(private val api: ApiClient) : CompanySource {

    override suspend fun companies(): CompanyList = api.get(ApiPaths.ME_ORGS, ApiMeOrgs.serializer()).toDomain()

    override suspend fun members(companyId: String): List<CompanyMember> =
        api.get(ApiPaths.orgMembers(companyId), MEMBERS).toMembers()

    private companion object {
        val MEMBERS = ListSerializer(ApiMember.serializer())
    }
}
