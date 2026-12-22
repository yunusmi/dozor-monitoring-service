package dev.dozor.services

import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import dev.dozor.core.company.CompanyRole
import dev.dozor.core.company.EnvScope
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class FakeServicesSourceTest {
    private val source = FakeServicesSource()

    @Test
    fun productionIsFifteenOfSixteenWithOneFailing() = runBlocking {
        val prod = source.services("env-prod")
        assertEquals(16, prod.size)
        assertEquals(ServicesSummary(15, 16), ServicesSummary.of(prod))
        assertEquals("gateway", ServicesOrder.forDisplay(prod).first().name)
    }

    @Test
    fun everyDependencyPointsAtAServiceThatExists() = runBlocking {
        val prod = source.services("env-prod")
        val ids = prod.map { it.id }.toSet()
        assertTrue(prod.flatMap { it.deps }.all { it.dependsOnId in ids })
        assertTrue(prod.any { d -> d.deps.any { !it.confirmed } }) // an edge found by traffic and not confirmed yet
    }

    @Test
    fun anUnknownEnvironmentIsNotFound() {
        try {
            runBlocking { source.services("nope") }
            fail("should fail")
        } catch (e: ApiException) {
            assertEquals(ApiErrorCode.NOT_FOUND, e.code)
        }
    }

    @Test
    fun theListedEnvironmentsAreTheOnesThatLoad() = runBlocking {
        for (env in source.environments()) assertTrue(source.services(env.id).isNotEmpty())
    }

    // ---- M4 (T-396) ----

    private val company = "11111111-1111-4111-8111-111111111111"

    @Test
    fun theGatewayIsTheMockupOneFailingOfFourAndAsksWhichToRun() = runBlocking {
        val checks = source.checks(company, "svc-gateway", "env-prod")
        assertEquals(4, checks.size)
        assertEquals(1, checks.count { it.state == CheckState.DOWN })
        val button = RunButton.of(ServiceActionRules.runnable(CompanyRole.ENGINEER, EnvScope.All, checks, listOf("env-prod", "env-stage")))
        assertTrue(button is RunButton.Pick)
        assertEquals(2, (button as RunButton.Pick).checks.size)
        // Every check id can go into a path.
        for (svc in source.services("env-prod")) source.checks(company, svc.id, "env-prod").forEach { ServicePaths.runCheck(it.id) }
    }

    @Test
    fun aDatabaseRunsTheOnlyAgentCheckAndAHeartbeatNone() = runBlocking {
        val db = source.checks(company, "svc-postgres", "env-prod")
        assertTrue(RunButton.of(ServiceActionRules.runnable(CompanyRole.ADMIN, EnvScope.All, db, listOf("env-prod"))) is RunButton.Single)
        val cron = source.checks(company, "svc-backup", "env-prod")
        assertEquals(RunButton.Hidden, RunButton.of(ServiceActionRules.runnable(CompanyRole.ADMIN, EnvScope.All, cron, listOf("env-prod"))))
    }

    @Test
    fun runNowAsTheApiAnswersIt() = runBlocking {
        assertEquals(RunReport(1, 1), source.runCheck(company, "chk-gw-push", "k1"))
        assertEquals(Triple("run", "chk-gw-push", "k1"), source.actions.single())
        try {
            source.runCheck(company, "chk-gw-api", "k2") // cloud only
            fail("must refuse")
        } catch (e: ApiException) {
            assertEquals(ApiErrorCode.INVALID_STATE, e.code)
            assertTrue(ServiceDetailLogic.isRefusal(e))
        }
        assertEquals(1, source.actions.size)
    }

    @Test
    fun aSilenceIsReadBackUntilItEnds() = runBlocking {
        val now = 1_800_000_000_000L
        assertEquals(null, source.silencedUntil(company, "svc-api", now))
        val plan = SilencePlan.make("svc-api", "t", now)
        source.silence(company, plan, "k")
        assertEquals(plan.endsAtMillis, source.silencedUntil(company, "svc-api", now))
        assertEquals(null, source.silencedUntil(company, "svc-api", plan.endsAtMillis))
        assertEquals(null, source.silencedUntil(company, "svc-auth", now))
    }

    @Test
    fun aFailingActionIsReportedOnceAndSendsNothing() = runBlocking {
        source.failNextAction = ApiException(ApiErrorCode.UNAVAILABLE, 503)
        try {
            source.silence(company, SilencePlan.make("svc-api", "t", 0), "k")
            fail("must fail")
        } catch (e: ApiException) {
            assertEquals(ApiErrorCode.UNAVAILABLE, e.code)
        }
        assertTrue(source.actions.isEmpty())
        source.silence(company, SilencePlan.make("svc-api", "t", 0), "k")
        assertEquals(1, source.actions.size)
    }
}
