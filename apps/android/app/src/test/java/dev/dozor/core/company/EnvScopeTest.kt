package dev.dozor.core.company

import dev.dozor.core.api.ApiJson
import org.junit.Assert.assertEquals
import org.junit.Test

/** `env_scope` of `GET /me/orgs` (T-396): null is every environment, a list is only those, anything else is unknown (fails closed). */
class EnvScopeTest {
    private fun scope(value: String?): EnvScope {
        val key = if (value == null) "" else ""","env_scope":$value"""
        val json = """{"items":[{"id":"a1","name":"A","slug":"a","timezone":"UTC","role":"engineer"$key}],"truncated":false}"""
        return ApiJson.instance.decodeFromString(ApiMeOrgs.serializer(), json).toDomain().items.single().envScope
    }

    @Test
    fun nullIsEveryEnvironmentAndAbsentIsUnknown() {
        assertEquals(EnvScope.All, scope("null"))
        assertEquals(EnvScope.Unknown, scope(null))
    }

    @Test
    fun aListIsOnlyThoseInLowerCaseAndAnEmptyOneIsNone() {
        assertEquals(EnvScope.Only(setOf("e1", "e2")), scope("""["E1","e2","e1"]"""))
        assertEquals(EnvScope.Only(emptySet()), scope("[]"))
    }

    @Test
    fun anythingElseIsUnknown() {
        assertEquals(EnvScope.Unknown, scope("\"all\""))
        assertEquals(EnvScope.Unknown, scope("{}"))
        assertEquals(EnvScope.Unknown, scope("[1]"))
        assertEquals(EnvScope.Unknown, scope("""["e1",null]"""))
        assertEquals(EnvScope.Unknown, scope("""["a b"]"""))
        assertEquals(EnvScope.Unknown, scope("true"))
    }

    @Test
    fun theListIsBoundedExactlyAtTheContractLimit() {
        val exactly = (1..EnvScope.MAX_ENV_SCOPE).joinToString(",") { "\"e$it\"" }
        assertEquals(EnvScope.MAX_ENV_SCOPE, (scope("[$exactly]") as EnvScope.Only).envIds.size)
        val over = (1..EnvScope.MAX_ENV_SCOPE + 1).joinToString(",") { "\"e$it\"" }
        assertEquals(EnvScope.Unknown, scope("[$over]"))
    }

    @Test
    fun aCompanyBuiltWithoutAScopeKnowsNone() {
        assertEquals(EnvScope.Unknown, Company("a1", "A", "a", "UTC", CompanyRole.OWNER).envScope)
    }
}
