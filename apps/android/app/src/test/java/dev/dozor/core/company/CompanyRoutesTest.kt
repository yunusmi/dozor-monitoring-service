package dev.dozor.core.company

import dev.dozor.core.api.ApiPaths
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** The header rules of Q-46 / T-374, kept equal to the web client (apps/web/src/app/api/client.ts). */
class CompanyRoutesTest {

    @Test
    fun accountRoutesNeverCarryTheHeader() {
        listOf(
            "/api/v1/auth/login", "/api/v1/auth/refresh", "/api/v1/auth/mfa", "/api/v1/invites/abc/accept", "/api/v1/heartbeat/xyz",
            "/api/v1/telegram/webhook/secret", "/api/v1/orgs", "/api/v1/me", "/api/v1/me/orgs", "/api/v1/me/sessions",
            "/api/v1/me/sessions/0b8a", "/api/v1/me/mfa/setup", "/api/v1/me/mfa/enable", "/api/v1/me/devices", "/api/v1/me/pairing-code",
            "/api/v1/me/password", "/api/v1/me/telegram/link", "/api/v1/me?x=1",
        ).forEach { path ->
            assertTrue(path, CompanyRoutes.isAccountPath(path))
            assertFalse(path, CompanyRoutes.carriesHeader(path))
        }
    }

    @Test
    fun companyRoutesWithoutTheCompanyInThePathCarryIt() {
        listOf(
            "/api/v1/incidents", "/api/v1/incidents/0b8a/ack", "/api/v1/environments", "/api/v1/services", "/api/v1/services/graph",
            "/api/v1/schedules", "/api/v1/schedules/s1/timeline", "/api/v1/schedules/s1/swap-requests",
            // role viewer, not account routes (the T-374 row names them)
            "/api/v1/me/shift", "/api/v1/me/notification-rules", "/api/v1/me/swap-requests", "/api/v1/me/swap-requests/r1/accept",
        ).forEach { path ->
            assertFalse(path, CompanyRoutes.isAccountPath(path))
            assertTrue(path, CompanyRoutes.carriesHeader(path))
        }
    }

    @Test
    fun aPathThatNamesItsCompanyDoesNotCarryIt() {
        listOf("/api/v1/orgs/acme", "/api/v1/orgs/acme/members", "/api/v1/orgs/0b8a/members/u-1", "/api/v1/orgs/acme?x=1").forEach { path ->
            assertFalse(path, CompanyRoutes.carriesHeader(path))
        }
    }

    @Test
    fun lookAlikesAreNotAccountRoutes() {
        // A prefix match must stop at a segment end: /me/orgsx or /mex is not /me/orgs or /me.
        listOf("/api/v1/me/orgsx", "/api/v1/mex", "/api/v1/authx/login", "/api/v1/orgsx").forEach { path ->
            assertFalse(path, CompanyRoutes.isAccountPath(path))
            assertTrue(path, CompanyRoutes.carriesHeader(path))
        }
    }

    @Test
    fun thePathsOfThisAppAreClassifiedAsExpected() {
        assertFalse(CompanyRoutes.carriesHeader(ApiPaths.LOGIN))
        assertFalse(CompanyRoutes.carriesHeader(ApiPaths.REFRESH))
        assertFalse(CompanyRoutes.carriesHeader(ApiPaths.LOGOUT))
        assertFalse(CompanyRoutes.carriesHeader(ApiPaths.ME))
        assertFalse(CompanyRoutes.carriesHeader(ApiPaths.ME_ORGS))
        assertFalse(CompanyRoutes.carriesHeader(ApiPaths.ME_MFA_SETUP))
        assertFalse(CompanyRoutes.carriesHeader(ApiPaths.orgMembers("0b8a")))
        assertTrue(CompanyRoutes.carriesHeader(ApiPaths.INCIDENTS))
        assertTrue(CompanyRoutes.carriesHeader(ApiPaths.incident("i1", "/notes")))
        assertTrue(CompanyRoutes.carriesHeader(ApiPaths.ENVIRONMENTS))
        assertTrue(CompanyRoutes.carriesHeader(ApiPaths.SERVICES_GRAPH))
        assertTrue(CompanyRoutes.carriesHeader(ApiPaths.schedule("s1", "/timeline")))
    }
}
