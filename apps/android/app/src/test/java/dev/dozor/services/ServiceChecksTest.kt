package dev.dozor.services

import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import dev.dozor.core.api.ApiJson
import dev.dozor.core.api.ErrorMapper
import dev.dozor.core.company.CompanyRole
import dev.dozor.core.company.EnvScope
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/** M4 read side, the action rules and the pure state changes (T-396). */
class ServiceChecksTest {
    private fun json(s: String): JsonElement = ApiJson.instance.parseToJsonElement(s)

    private val agentA = "agent:aaaaaaaa-0000-4000-8000-000000000001"
    private val agentB = "agent:bbbbbbbb-0000-4000-8000-000000000002"

    private fun row(
        id: String = "c1",
        kind: String = "http",
        config: String = """{"method":"GET","path":"/health","expect":{"status":200}}""",
        runFrom: String = """["fra"]""",
        envIds: String? = "null",
        stats: String? = """{"p95_ms":92,"recent":["up","up"]}""",
        extra: String = "",
    ): String {
        val env = if (envIds == null) "" else ""","env_ids":$envIds"""
        val st = if (stats == null) "" else ""","stats":$stats"""
        return """{"id":"$id","service_id":"s1","kind":"$kind","config":$config,"interval_s":30,"run_from":$runFrom$env$st,"severity":"critical"$extra}"""
    }

    private fun checks(vararg rows: String) = CheckWire.decode(json("[${rows.joinToString(",")}]"))

    private fun check(
        id: String = "c1",
        kind: String = "http",
        runFrom: List<String> = listOf(agentA),
        envs: CheckEnvs = CheckEnvs.OfService,
        state: CheckState = CheckState.UP,
    ) = ServiceCheck(id, kind, "GET /x", 30, runFrom, envs, 10, state)

    // ---- read side ----

    @Test
    fun anHttpRowIsMethodAndPathWithItsP95AndLastBar() {
        val c = checks(row()).single()
        assertEquals("GET /health", c.target)
        assertEquals(92, c.p95Ms)
        assertEquals(30, c.intervalS)
        assertEquals(CheckState.UP, c.state)
        assertEquals(CheckEnvs.OfService, c.envs)
        assertFalse(c.runsOnAgent)
    }

    @Test
    fun theLastHourDecidesTheState() {
        assertEquals(CheckState.DOWN, checks(row(stats = """{"p95_ms":5,"recent":["up","down"]}""")).single().state)
        assertEquals(CheckState.UP, checks(row(stats = """{"p95_ms":5,"recent":["down","up"]}""")).single().state)
        // No bars, no stats, an unknown bar: nothing is claimed, never healthy.
        assertEquals(CheckState.NONE, checks(row(stats = """{"p95_ms":null,"recent":[]}""")).single().state)
        assertEquals(CheckState.NONE, checks(row(stats = null)).single().state)
        assertEquals(CheckState.NONE, checks(row(stats = """{"p95_ms":1,"recent":["degraded"]}""")).single().state)
        assertNull(checks(row(stats = """{"p95_ms":"92","recent":[]}""")).single().p95Ms) // a string is not a number
        assertNull(checks(row(stats = """{"p95_ms":-1,"recent":[]}""")).single().p95Ms)
    }

    @Test
    fun targetsOfTheOtherKindsFollowTheWebList() {
        assertEquals("db.local:5432/main", CheckWire.target("postgres", json("""{"host":"db.local","port":5432,"db":"main"}""").jsonObject))
        assertEquals("cache:6379", CheckWire.target("redis", json("""{"host":"cache","port":6379}""").jsonObject))
        assertEquals("example.com", CheckWire.target("ssl", json("""{"host":"example.com"}""").jsonObject))
        assertEquals("example.com \u00b7 A", CheckWire.target("dns", json("""{"name":"example.com","type":"A"}""").jsonObject))
        assertEquals("b1:9092 +2", CheckWire.target("kafka", json("""{"brokers":["b1:9092","b2:9092","b3:9092"]}""").jsonObject))
        assertEquals("0 3 * * * \u00b7 UTC", CheckWire.target("heartbeat", json("""{"cron":"0 3 * * *","tz":"UTC"}""").jsonObject))
        assertEquals("", CheckWire.target("future-kind", json("""{"host":"x"}""").jsonObject))
        assertEquals("", CheckWire.target("http", JsonObject(emptyMap())))
    }

    @Test
    fun aLongTargetIsCut() {
        val long = "/" + "a".repeat(500)
        assertEquals(CheckWire.MAX_TARGET, checks(row(config = """{"method":"GET","path":"$long"}""")).single().target.length)
    }

    @Test
    fun rowsWithoutAUsableIdOrKindAreDroppedAndRepeatsKeptOnce() {
        val list = checks(
            """{"kind":"http"}""",
            row(id = "a b"),
            """{"id":"no-kind"}""",
            "42",
            row(id = "c1"),
            row(id = "C1"),
            row(id = "c2", config = "\"not an object\""),
        )
        assertEquals(listOf("c1", "c2"), list.map { it.id })
        assertEquals("", list[1].target)
    }

    @Test
    fun anAnswerThatIsNoListIsMalformed() {
        try {
            CheckWire.decode(json("""{"items":[]}"""))
            fail("must refuse")
        } catch (e: ApiException) {
            assertEquals(ApiErrorCode.MALFORMED_RESPONSE, e.code)
        }
    }

    @Test
    fun theListIsCutAtTheContractBound() {
        val exactly = (1..CheckWire.MAX_CHECKS).joinToString(",") { row(id = "c$it") }
        assertEquals(CheckWire.MAX_CHECKS, CheckWire.decode(json("[$exactly]")).size)
        val over = (1..CheckWire.MAX_CHECKS + 1).joinToString(",") { row(id = "c$it") }
        assertEquals(CheckWire.MAX_CHECKS, CheckWire.decode(json("[$over]")).size)
    }

    @Test
    fun envIdsAreReadStrictly() {
        assertEquals(CheckEnvs.OfService, checks(row(envIds = "null")).single().envs)
        assertEquals(CheckEnvs.Only(setOf("e1", "e2")), checks(row(envIds = """["E1","e2"]""")).single().envs)
        // Absent, empty, a number, a bad id: the scope rule cannot be applied.
        assertEquals(CheckEnvs.Unknown, checks(row(envIds = null)).single().envs)
        assertEquals(CheckEnvs.Unknown, checks(row(envIds = "[]")).single().envs)
        assertEquals(CheckEnvs.Unknown, checks(row(envIds = "[1]")).single().envs)
        assertEquals(CheckEnvs.Unknown, checks(row(envIds = """["a/b"]""")).single().envs)
        assertEquals(CheckEnvs.Unknown, checks(row(envIds = "\"e1\"")).single().envs)
    }

    @Test
    fun onlyAgentLocationsMakeACheckRunnable() {
        assertTrue(checks(row(runFrom = """["fra","$agentA"]""")).single().runsOnAgent)
        assertFalse(checks(row(runFrom = """["fra","hel","msk"]""")).single().runsOnAgent)
        assertFalse(checks(row(runFrom = """["agent:not-a-uuid"]""")).single().runsOnAgent)
        assertFalse(checks(row(runFrom = """["AGENT:AAAAAAAA-0000-4000-8000-000000000001"]""")).single().runsOnAgent)
        // A heartbeat has no locations; even with one, nothing runs it.
        assertFalse(checks(row(kind = "heartbeat", config = """{"cron":"* * * * *","tz":"UTC"}""", runFrom = """["$agentA"]""")).single().runsOnAgent)
        assertEquals(listOf(agentA), checks(row(runFrom = """["fra","$agentA"]""")).single().agentLocations)
    }

    @Test
    fun failingChecksComeFirstOtherwiseTheServerOrder() {
        val list = listOf(check("a"), check("b", state = CheckState.DOWN), check("c", state = CheckState.NONE), check("d", state = CheckState.DOWN))
        assertEquals(listOf("b", "d", "a", "c"), list.forDisplay().map { it.id })
    }

    // ---- run-now answer ----

    @Test
    fun theRunAnswerCountsTheAgentsThatGotIt() {
        val r = RunWire.decode(json("""{"runs":[{"agent_id":"x","outcome":"sent"},{"agent_id":"y","outcome":"not_connected"},{"outcome":"new-one"}]}"""))
        assertEquals(RunReport(1, 3), r)
        assertEquals(RunReport(null, null), RunWire.decode(json("""{"something":"else"}""")))
        assertEquals(RunReport(null, null), RunWire.decode(json("[]")))
    }

    // ---- maintenance ----

    private val now = 1_800_000_000_000L
    private fun iso(ms: Long) = SilencePlan.iso(ms)
    private fun window(
        starts: Long = now - 60_000,
        ends: Long = now + 3_600_000,
        services: String = "[\"S1\"]",
        suppress: String = "true",
        repeat: String = "null",
    ) = """{"id":"w","title":"t","starts_at":"${iso(starts)}","ends_at":"${iso(ends)}","service_ids":$services,"message":"","suppress_alerts":$suppress,"repeat":$repeat}"""

    private fun until(vararg w: String) = MaintenanceWire.silencedUntil(json("""{"items":[${w.joinToString(",")}],"next_cursor":null}"""), "s1", now)

    @Test
    fun anOpenSuppressingWindowOfTheServiceSilencesIt() {
        assertEquals(now + 3_600_000, until(window()))
        assertEquals(now + 7_200_000, until(window(), window(ends = now + 7_200_000)))
    }

    @Test
    fun windowBoundariesAreExact() {
        assertEquals(now + 1, until(window(starts = now, ends = now + 1))) // starts exactly now: open
        assertNull(until(window(starts = now - 10, ends = now))) // ends exactly now: over
        assertNull(until(window(starts = now + 1, ends = now + 10))) // not started
    }

    @Test
    fun otherWindowsDoNotCount() {
        assertNull(until(window(services = "[\"s2\"]")))
        assertNull(until(window(suppress = "false")))
        assertNull(until(window(suppress = "\"true\"")))
        assertNull(until(window(repeat = "\"weekly\"")))
        assertNull(until("""{"starts_at":"yesterday","ends_at":"tomorrow","service_ids":["s1"],"suppress_alerts":true}"""))
        assertNull(until("7"))
        try {
            MaintenanceWire.silencedUntil(json("[]"), "s1", now)
            fail("must refuse")
        } catch (e: ApiException) {
            assertEquals(ApiErrorCode.MALFORMED_RESPONSE, e.code)
        }
    }

    @Test
    fun aSilencePlanIsOneHourFromNowInWholeSeconds() {
        val plan = SilencePlan.make("s1", "  Тишина с телефона (1 ч)  ", now + 789)
        assertEquals(now, plan.startsAtMillis)
        assertEquals(now + 3_600_000, plan.endsAtMillis)
        assertEquals("Тишина с телефона (1 ч)", plan.title)
        val body = ApiJson.instance.encodeToJsonElement(MaintenanceBody.serializer(), plan.body()).jsonObject
        // Exactly the keys of the strict contract body; `repeat` is left out.
        assertEquals(setOf("title", "starts_at", "ends_at", "service_ids", "message", "suppress_alerts"), body.keys)
        assertEquals("\"2027-01-15T08:00:00Z\"", body["starts_at"].toString())
        assertEquals("\"2027-01-15T09:00:00Z\"", body["ends_at"].toString())
        assertEquals("[\"s1\"]", body["service_ids"].toString())
        assertEquals("true", body["suppress_alerts"].toString())
        assertEquals(SilencePlan.MAX_TITLE, SilencePlan.make("s1", "x".repeat(300), now).title.length)
        assertEquals("Silence", SilencePlan.make("s1", "   ", now).title)
    }

    // ---- who may press what ----

    private val serviceEnvs = listOf("e1", "E2")

    @Test
    fun silenceIsForEngineersAndAboveWithEveryEnvironment() {
        for (role in listOf(CompanyRole.OWNER, CompanyRole.ADMIN, CompanyRole.ENGINEER)) assertTrue(ServiceActionRules.maySilence(role, EnvScope.All))
        assertFalse(ServiceActionRules.maySilence(CompanyRole.VIEWER, EnvScope.All))
        assertFalse(ServiceActionRules.maySilence(CompanyRole.UNKNOWN, EnvScope.All))
        // A window has no environment: any limit is refused by the API (env_scope_denied), even one covering everything.
        assertFalse(ServiceActionRules.maySilence(CompanyRole.ADMIN, EnvScope.Only(setOf("e1", "e2"))))
        assertFalse(ServiceActionRules.maySilence(CompanyRole.OWNER, EnvScope.Unknown))
    }

    @Test
    fun runNowNeedsAnEngineerAndAnAgentLocation() {
        val agent = check()
        assertTrue(ServiceActionRules.mayRun(CompanyRole.ENGINEER, EnvScope.All, agent, serviceEnvs))
        assertFalse(ServiceActionRules.mayRun(CompanyRole.VIEWER, EnvScope.All, agent, serviceEnvs))
        assertFalse(ServiceActionRules.mayRun(CompanyRole.UNKNOWN, EnvScope.All, agent, serviceEnvs))
        assertFalse(ServiceActionRules.mayRun(CompanyRole.OWNER, EnvScope.Unknown, agent, serviceEnvs))
        assertFalse(ServiceActionRules.mayRun(CompanyRole.OWNER, EnvScope.All, check(runFrom = listOf("fra", "hel")), serviceEnvs))
        assertFalse(ServiceActionRules.mayRun(CompanyRole.OWNER, EnvScope.All, check(kind = "heartbeat"), serviceEnvs))
    }

    @Test
    fun aLimitedMemberMustCoverEveryEnvironmentOfTheCheck() {
        val ofService = check(envs = CheckEnvs.OfService)
        assertTrue(ServiceActionRules.mayRun(CompanyRole.ENGINEER, EnvScope.Only(setOf("e1", "e2")), ofService, serviceEnvs))
        assertFalse(ServiceActionRules.mayRun(CompanyRole.ENGINEER, EnvScope.Only(setOf("e1")), ofService, serviceEnvs))
        val onlyE1 = check(envs = CheckEnvs.Only(setOf("e1")))
        assertTrue(ServiceActionRules.mayRun(CompanyRole.ENGINEER, EnvScope.Only(setOf("e1")), onlyE1, serviceEnvs))
        assertFalse(ServiceActionRules.mayRun(CompanyRole.ENGINEER, EnvScope.Only(setOf("e2")), onlyE1, serviceEnvs))
        assertFalse(ServiceActionRules.mayRun(CompanyRole.ENGINEER, EnvScope.Only(emptySet()), onlyE1, serviceEnvs))
        // Envs the app cannot read, or nothing to cover: hidden (fails closed).
        assertFalse(ServiceActionRules.mayRun(CompanyRole.ENGINEER, EnvScope.Only(setOf("e1", "e2")), check(envs = CheckEnvs.Unknown), serviceEnvs))
        assertFalse(ServiceActionRules.mayRun(CompanyRole.ENGINEER, EnvScope.Only(setOf("e1")), ofService, emptyList()))
        // Every environment: the scope rule does not apply.
        assertTrue(ServiceActionRules.mayRun(CompanyRole.ENGINEER, EnvScope.All, check(envs = CheckEnvs.Unknown), emptyList()))
    }

    @Test
    fun theRunButtonIsHiddenRunsTheOnlyOneOrAsks() {
        val a = check("a")
        val cloud = check("cloud", runFrom = listOf("fra"))
        val b = check("b")
        assertEquals(RunButton.Hidden, RunButton.of(ServiceActionRules.runnable(CompanyRole.ENGINEER, EnvScope.All, listOf(cloud), serviceEnvs)))
        assertEquals(RunButton.Single(a), RunButton.of(ServiceActionRules.runnable(CompanyRole.ENGINEER, EnvScope.All, listOf(cloud, a), serviceEnvs)))
        assertEquals(RunButton.Pick(listOf(a, b)), RunButton.of(ServiceActionRules.runnable(CompanyRole.ENGINEER, EnvScope.All, listOf(a, cloud, b), serviceEnvs)))
        assertEquals(RunButton.Hidden, RunButton.of(ServiceActionRules.runnable(CompanyRole.VIEWER, EnvScope.All, listOf(a, b), serviceEnvs)))
    }

    // ---- state changes ----

    @Test
    fun onlyAnAnswered4xxOrALocalRefusalIsDefinite() {
        for (status in listOf(400, 403, 404, 409, 422, 429)) {
            assertTrue("$status", ServiceDetailLogic.isRefusal(ApiException(ErrorMapper.fallbackFor(status), status)))
        }
        assertFalse(ServiceDetailLogic.isRefusal(ApiException(ApiErrorCode.UNKNOWN, 408)))
        assertFalse(ServiceDetailLogic.isRefusal(ApiException(ApiErrorCode.IDEMPOTENCY_IN_PROGRESS, 409)))
        assertFalse(ServiceDetailLogic.isRefusal(ApiException(ApiErrorCode.INTERNAL, 500)))
        assertFalse(ServiceDetailLogic.isRefusal(ApiException(ApiErrorCode.UNAVAILABLE, 503)))
        assertFalse(ServiceDetailLogic.isRefusal(ApiException(ApiErrorCode.NETWORK)))
        assertFalse(ServiceDetailLogic.isRefusal(ApiException(ApiErrorCode.TIMEOUT)))
        assertFalse(ServiceDetailLogic.isRefusal(ApiException(ApiErrorCode.MALFORMED_RESPONSE, 200)))
        assertTrue(ServiceDetailLogic.isRefusal(ApiException(ApiErrorCode.VALIDATION_FAILED))) // refused before sending
    }

    @Test
    fun anActionStartsOnlyOnLoadedDataOfTheCurrentScopeAndOneAtATime() {
        val fresh = ServiceDetailState()
        assertFalse(ServiceDetailLogic.canStart(fresh, 1))
        val loaded = ServiceDetailLogic.loaded(ServiceDetailLogic.loading(fresh), listOf(check()), 1)
        assertTrue(ServiceDetailLogic.canStart(loaded, 1))
        assertFalse(ServiceDetailLogic.canStart(loaded, 2)) // the scope moved since the read
        assertFalse(ServiceDetailLogic.canStart(ServiceDetailLogic.startedRun(loaded, PendingRun("c1", "k")), 1))
    }

    // ---- retries never store a second window (review blocker) ----

    private fun keys(): () -> String {
        var n = 0
        return { "key-${++n}" }
    }

    @Test
    fun aSilenceWithoutADefiniteAnswerIsResentWithTheSameBodyAndKey() {
        val newKey = keys()
        val loaded = ServiceDetailLogic.loaded(ServiceDetailState(), listOf(check()), 1)
        val first = ServiceDetailLogic.silenceAttempt(loaded, "s1", "t", now, newKey)
        assertEquals("key-1", first.key)
        val maybe = ServiceDetailLogic.failed(ServiceDetailLogic.startedSilence(loaded, first), ServiceAction.SILENCE, ApiException(ApiErrorCode.TIMEOUT))
        assertEquals(first, maybe.pendingSilence)
        // Ten minutes later: the same window and key, and the confirmation names the frozen end, not a new hour.
        val later = now + 600_000
        assertEquals(first, ServiceDetailLogic.silenceAttempt(maybe, "s1", "other title", later, newKey))
        assertEquals(first.plan.endsAtMillis, ServiceDetailLogic.proposedEnd(maybe, "s1", later))
        // A reload keeps the attempt.
        assertEquals(first, ServiceDetailLogic.loaded(maybe, listOf(check()), 1).pendingSilence)
    }

    @Test
    fun aFrozenSilenceIsDroppedOnSuccessOnRefusalAndOnceItsWindowEnded() {
        val newKey = keys()
        val loaded = ServiceDetailLogic.loaded(ServiceDetailState(), listOf(check()), 1)
        val first = ServiceDetailLogic.silenceAttempt(loaded, "s1", "t", now, newKey)
        val running = ServiceDetailLogic.startedSilence(loaded, first)
        val maybe = ServiceDetailLogic.failed(running, ServiceAction.SILENCE, ApiException(ApiErrorCode.UNAVAILABLE, 503))

        assertNull(ServiceDetailLogic.silenced(running, first.plan).pendingSilence)
        val refused = ServiceDetailLogic.failed(running, ServiceAction.SILENCE, ApiException(ApiErrorCode.FORBIDDEN, 403))
        assertNull(refused.pendingSilence)
        assertEquals("key-2", ServiceDetailLogic.silenceAttempt(refused, "s1", "t", now, newKey).key)

        // Exactly at its end the window is over: a new hour from now with a new key.
        val end = first.plan.endsAtMillis
        val fresh = ServiceDetailLogic.silenceAttempt(maybe, "s1", "t", end, newKey)
        assertEquals("key-3", fresh.key)
        assertEquals(end, fresh.plan.startsAtMillis)
        assertEquals(end + 3_600_000, ServiceDetailLogic.proposedEnd(maybe, "s1", end))
        // Another service never reuses it.
        assertEquals("key-4", ServiceDetailLogic.silenceAttempt(maybe, "s2", "t", now, newKey).key)
    }

    @Test
    fun aRunWithoutADefiniteAnswerReusesItsKeyForTheSameCheckOnly() {
        val newKey = keys()
        val loaded = ServiceDetailLogic.loaded(ServiceDetailState(), listOf(check("a"), check("b")), 1)
        val first = ServiceDetailLogic.runAttempt(loaded, "a", newKey)
        val maybe = ServiceDetailLogic.failed(ServiceDetailLogic.startedRun(loaded, first), ServiceAction.RUN, ApiException(ApiErrorCode.NETWORK))
        assertEquals(first, ServiceDetailLogic.runAttempt(maybe, "a", newKey))
        assertEquals("key-2", ServiceDetailLogic.runAttempt(maybe, "b", newKey).key)
        assertNull(ServiceDetailLogic.ran(ServiceDetailLogic.startedRun(maybe, first), check("a"), RunReport(1, 1)).pendingRun)
        val refused = ServiceDetailLogic.failed(ServiceDetailLogic.startedRun(maybe, first), ServiceAction.RUN, ApiException(ApiErrorCode.ENV_SCOPE_DENIED, 403))
        assertNull(refused.pendingRun)
        assertEquals(ActionResult.Refused(ServiceAction.RUN, ApiErrorCode.ENV_SCOPE_DENIED), refused.result)
        // A refused run leaves a pending silence alone (and the other way round).
        val both = maybe.copy(pendingSilence = PendingSilence(SilencePlan.make("s1", "t", now), "s"))
        assertEquals(both.pendingSilence, ServiceDetailLogic.failed(both, ServiceAction.RUN, ApiException(ApiErrorCode.CONFLICT, 409)).pendingSilence)
        assertEquals(first, ServiceDetailLogic.failed(both, ServiceAction.SILENCE, ApiException(ApiErrorCode.CONFLICT, 409)).pendingRun)
    }

    @Test
    fun outcomesOfAnAction() {
        val loaded = ServiceDetailLogic.loaded(ServiceDetailState(), listOf(check()), 1)
        val plan = SilencePlan.make("s1", "t", now)
        val running = ServiceDetailLogic.startedSilence(loaded, PendingSilence(plan, "k"))
        val done = ServiceDetailLogic.silenced(running, plan)
        assertNull(done.running)
        assertEquals(plan.endsAtMillis, done.silencedUntil)
        assertEquals(ActionResult.Silenced(plan.endsAtMillis), done.result)

        val refused = ServiceDetailLogic.failed(running, ServiceAction.SILENCE, ApiException(ApiErrorCode.ENV_SCOPE_DENIED, 403))
        assertEquals(ActionResult.Refused(ServiceAction.SILENCE, ApiErrorCode.ENV_SCOPE_DENIED), refused.result)
        assertNull(refused.silencedUntil)

        val maybe = ServiceDetailLogic.failed(running, ServiceAction.SILENCE, ApiException(ApiErrorCode.TIMEOUT))
        assertEquals(ActionResult.MaybeApplied(ServiceAction.SILENCE), maybe.result)
        assertNull(maybe.running)

        val ran = ServiceDetailLogic.ran(ServiceDetailLogic.startedRun(loaded, PendingRun("c1", "k")), check(), RunReport(1, 2))
        assertEquals(ActionResult.RunSent("GET /x", RunReport(1, 2)), ran.result)
    }

    @Test
    fun aReadWindowCountsOnlyWhileOpen() {
        val s = ServiceDetailState()
        assertEquals(now + 1, ServiceDetailLogic.silenceRead(s, now + 1, now).silencedUntil)
        assertNull(ServiceDetailLogic.silenceRead(s, now, now).silencedUntil)
        assertNull(ServiceDetailLogic.silenceRead(s.copy(silencedUntil = now + 5), null, now).silencedUntil)
    }

    @Test
    fun aFailedReloadKeepsTheChecksOnScreen() {
        val loaded = ServiceDetailLogic.loaded(ServiceDetailState(), listOf(check(), check("b", state = CheckState.DOWN)), 3)
        assertEquals(listOf("b", "c1"), loaded.checks.map { it.id })
        assertEquals(1, loaded.failing)
        val failed = ServiceDetailLogic.loadFailed(ServiceDetailLogic.loading(loaded), ApiErrorCode.NETWORK)
        assertEquals(2, failed.checks.size)
        assertEquals(ApiErrorCode.NETWORK, failed.error)
        assertFalse(failed.loading)
    }
}

