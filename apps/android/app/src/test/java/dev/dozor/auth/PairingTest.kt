package dev.dozor.auth

import dev.dozor.core.FakeTransport
import dev.dozor.core.SESSION_JSON
import dev.dozor.core.api.ApiClient
import dev.dozor.core.api.ApiConfig
import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import dev.dozor.core.api.Region
import dev.dozor.core.reply
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File

class PairingTest {
    @Test
    fun oneHostHasNoRegionChoiceButExistingSessionKeysRemainDistinct() {
        assertFalse(Region.hasRegionChoice)
        assertEquals(Region.EU, Region.fromWire("eu"))
        assertEquals(Region.RU, Region.fromWire("ru"))
    }

    /** The shape the API issues: `dz_pair_` + 49 base62 characters. */
    private val code = "dz_pair_" + "aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1eF3hJ5kL7nP9rS2uV4x"

    private fun payload(vararg params: String) = "dozor://pair?" + params.joinToString("&")
    private fun release(raw: String?) = PairingPayload.parse(raw, localBackend = false)
    private fun debug(raw: String?) = PairingPayload.parse(raw, localBackend = true)
    private fun enc(server: String) = java.net.URLEncoder.encode(server, "UTF-8")

    @Test
    fun aQrCannotSelectOrReplaceTheExplicitSelfHostedServer() {
        val server = ApiConfig.https("https://team.example.org:8443")
        fun scan(origin: String) = PairingPayload.parse(payload("code=$code", "server=" + enc(origin)), false, server)
        assertSame(PairingTarget.CurrentServer, target(scan("https://TEAM.example.org:8443/")))
        for (other in listOf("https://app.dozor.run", "https://team.example.org", "https://other.example.org:8443", "http://team.example.org:8443")) {
            assertTrue(scan(other) is PairingScan.ForeignServer)
        }
        assertSame(PairingScan.NotDozor, PairingPayload.parse(payload("code=$code"), false, server))
        assertTrue(release(payload("code=$code", "server=" + enc(server.origin))) is PairingScan.ForeignServer)
    }

    private fun target(scan: PairingScan): PairingTarget {
        assertTrue("expected Ready, got $scan", scan is PairingScan.Ready)
        val ready = scan as PairingScan.Ready
        assertEquals(code, ready.code)
        return ready.target
    }

    @Test
    fun theCodeIsExactlyTheIssuersShape() {
        assertEquals(57, code.length)
    }

    // ---- accepted payloads ----

    @Test
    fun releaseTakesOnlyThePinnedHostAsTheWebEncodesIt() {
        assertEquals(PairingTarget.CurrentServer, target(release(payload("code=$code", "server=${enc("https://app.dozor.run")}"))))
        // Unencoded, upper case host, default port, a trailing slash: still exactly that origin.
        assertEquals(PairingTarget.CurrentServer, target(release(payload("server=https://APP.dozor.run:443/", "code=$code"))))
        assertEquals(PairingTarget.CurrentServer, target(release(payload("code=$code", "server=https://app.dozor.run"))))
    }

    @Test
    fun aPayloadWithoutServerGoesToTheServerThisBuildUses() {
        assertEquals(PairingTarget.CurrentServer, target(release(payload("code=$code"))))
        assertEquals(PairingTarget.CurrentServer, target(debug(payload("code=$code"))))
        assertEquals(PairingTarget.CurrentServer, target(release("DOZOR://PAIR?code=$code")))
    }

    @Test
    fun debugTakesOnlyLoopbackAndEmulatorServers() {
        for (server in listOf("http://localhost:3000", "http://127.0.0.1:5173", "http://10.0.2.2:3000", "http://[::1]:3000", "https://localhost")) {
            assertEquals(server, PairingTarget.CurrentServer, target(debug(payload("code=$code", "server=${enc(server)}"))))
        }
    }

    @Test
    fun unknownParametersAreIgnoredForAnAdditiveServerChange() {
        assertEquals(PairingTarget.CurrentServer, target(release(payload("v=2", "code=$code", "lang=ru"))))
    }

    // ---- another server: refused, host shown, nothing sent ----

    @Test
    fun releaseRefusesEveryOtherServerAndNamesIt() {
        val cases = mapOf(
            "https://evil.example" to "evil.example",
            "https://app.dozor.run.evil.example" to "app.dozor.run.evil.example",
            "https://dozor.run" to "dozor.run",
            "https://app.dozor.run:8443" to "app.dozor.run:8443",
            "http://app.dozor.run" to "app.dozor.run", // cleartext is never the region server
            "http://localhost:3000" to "localhost:3000", // a developer's QR on a release build
            "https://xn--80ak6aa92e.com" to "xn--80ak6aa92e.com", // an IDN shows in its ASCII form
        )
        for ((server, shown) in cases) {
            assertEquals(server, PairingScan.ForeignServer(shown), release(payload("code=$code", "server=${enc(server)}")))
        }
    }

    @Test
    fun debugRefusesTheProductionServers() {
        assertEquals(PairingScan.ForeignServer("app.dozor.run"), debug(payload("code=$code", "server=${enc("https://app.dozor.run")}")))
        assertEquals(PairingScan.ForeignServer("evil.example:3000"), debug(payload("code=$code", "server=${enc("http://evil.example:3000")}")))
    }

    @Test
    fun aLongForeignHostIsCutAndAnUnprintableOneIsNotShown() {
        val long = "a".repeat(60) + "." + "b".repeat(60) + ".example"
        val shown = (release(payload("code=$code", "server=${enc("https://$long")}")) as PairingScan.ForeignServer).host!!
        assertEquals(PairingPayload.MAX_HOST_SHOWN, shown.length)
        assertTrue(shown.endsWith("…"))
        assertEquals("a".repeat(PairingPayload.MAX_HOST_SHOWN), PairingPayload.shownHost("a".repeat(PairingPayload.MAX_HOST_SHOWN), -1))
        assertNull(PairingPayload.shownHost("ex_ample.com", -1))
        assertNull(PairingPayload.shownHost("bad host", -1))
    }

    // ---- malformed: refused before anything else ----

    @Test
    fun everythingElseIsNotADozorPairingCode() {
        val bad = listOf(
            null, "", " ", "hello", "https://app.dozor.run/?code=$code",
            "dozor://other?code=$code", "dozor://pair/x?code=$code", "dozor://pair/?code=$code", "dozor:pair?code=$code",
            "dozor://u@pair?code=$code", "dozor://pair:1?code=$code", "dozor://pair?code=$code#f", "dozor://pair",
            "dozor://pair?", " dozor://pair?code=$code", "dozor://pair?code=$code ", "dozor://pair?code=$code\n",
            "dozor://pair?code=$code&code=$code", // the same key twice: which one would be sent?
            payload("code=$code", "server=https://app.dozor.run", "server=https://app.dozor.run"),
            payload("code=" + code.dropLast(1)), payload("code=${code}x"), payload("code=" + code.replace("dz_pair_", "dz_rt_")),
            payload("code=" + code.dropLast(1) + "-"), payload("code=" + code.dropLast(1) + "%zz"), payload("code=" + code.dropLast(1) + "+"),
            payload("code="), payload("code"), payload("=x", "code=$code"), payload("code=$code", ""),
            payload("code=$code", "server="),
            "dozor://pair?code=${code.dropLast(1)}ё", // non-ASCII
        )
        for (raw in bad) assertEquals(raw.toString(), PairingScan.NotDozor, release(raw))
    }

    @Test
    fun aServerThatIsNotABareOriginIsRefusedWithoutNamingIt() {
        val bad = listOf(
            "ftp://app.dozor.run", "javascript:alert(1)", "https://app.dozor.run/api", "https://user@app.dozor.run", "https://app.dozor.run?x=1",
            "https://app.dozor.run#x", "https://", "app.dozor.run", "https://app.dozor.run/ ", "https://ру.dozor.run",
        )
        for (server in bad) assertEquals(server, PairingScan.NotDozor, release(payload("code=$code", "server=${enc(server)}")))
    }

    @Test
    fun lengthAndParameterCountAreBoundedExactlyAtTheLimit() {
        val head = payload("code=$code", "pad=")
        val atLimit = head + "x".repeat(PairingPayload.MAX_LENGTH - head.length)
        assertEquals(PairingPayload.MAX_LENGTH, atLimit.length)
        assertTrue(release(atLimit) is PairingScan.Ready)
        assertEquals(PairingScan.NotDozor, release(atLimit + "x"))

        val eight = listOf("code=$code") + (1..7).map { "p$it=1" }
        assertTrue(release(payload(*eight.toTypedArray())) is PairingScan.Ready)
        assertEquals(PairingScan.NotDozor, release(payload(*(eight + "p8=1").toTypedArray())))
    }

    // ---- the local life of a scanned code (T-230 rule) ----

    @Test
    fun theLifeFollowsTheHintOnlyWhenItIsAheadAndCapsItAtTheServerLife() {
        val now = 1_000_000L
        assertEquals(now + PairingLife.LOCAL_TTL_MS, PairingLife.deadline(null, now))
        assertEquals(now + PairingLife.LOCAL_TTL_MS, PairingLife.deadline(now, now)) // exactly now: not ahead
        assertEquals(now + PairingLife.LOCAL_TTL_MS, PairingLife.deadline(now - 1, now))
        assertEquals(now + 1, PairingLife.deadline(now + 1, now))
        assertEquals(now + 3 * 60_000L, PairingLife.deadline(now + 3 * 60_000L, now))
        assertEquals(now + PairingLife.SERVER_MAX_MS, PairingLife.deadline(now + PairingLife.SERVER_MAX_MS, now))
        assertEquals(now + PairingLife.SERVER_MAX_MS, PairingLife.deadline(now + PairingLife.SERVER_MAX_MS + 1, now))
        assertEquals(now + PairingLife.SERVER_MAX_MS, PairingLife.deadline(Long.MAX_VALUE, now))
        assertEquals(5 * 60_000L, PairingLife.LOCAL_TTL_MS)
        assertEquals(10 * 60_000L, PairingLife.SERVER_MAX_MS)
    }

    // ---- state steps ----

    private fun confirmed(now: Long): AuthUiState =
        AuthUiState().scanned(PairingScan.Ready(code, PairingTarget.RegionServer(Region.EU)), now)

    @Test
    fun aCheckedCodeWaitsForConfirmationWithTheLocalLife() {
        val s = confirmed(now = 500L)
        val step = s.step as AuthStep.PairConfirm
        assertEquals(code, step.pairing.code)
        assertEquals(PairingTarget.RegionServer(Region.EU), step.pairing.target)
        assertEquals(500L + PairingLife.LOCAL_TTL_MS, step.pairing.deadline)
        assertNull(s.pairingIssue)
        assertFalse(s.busy)
    }

    @Test
    fun aRefusedScanStaysOnSignInWithTheReason() {
        val before = AuthUiState(error = ApiErrorCode.NETWORK, attemptsLeft = 2)
        val foreign = before.scanned(PairingScan.ForeignServer("evil.example"), 0)
        assertEquals(AuthStep.SignIn, foreign.step)
        assertEquals(PairingIssue.ForeignServer("evil.example"), foreign.pairingIssue)
        assertNull(foreign.error)
        assertNull(foreign.attemptsLeft)
        assertEquals(PairingIssue.NotDozor, before.scanned(PairingScan.NotDozor, 0).pairingIssue)
    }

    @Test
    fun theCodeIsDroppedExactlyAtItsDeadlineButNotWhileARequestRuns() {
        val s = confirmed(now = 0L)
        val deadline = (s.step as AuthStep.PairConfirm).pairing.deadline
        assertSame(s, s.pairingDue(deadline - 1))
        val expired = s.pairingDue(deadline)
        assertEquals(AuthStep.SignIn, expired.step)
        assertEquals(PairingIssue.Expired, expired.pairingIssue)
        val busy = s.started()
        assertSame(busy, busy.pairingDue(deadline + 1))
        val signIn = AuthUiState()
        assertSame(signIn, signIn.pairingDue(Long.MAX_VALUE))
    }

    @Test
    fun aRefusalOfTheServerDropsTheCodeAndAConnectionFailureKeepsIt() {
        val s = confirmed(now = 0L).started()
        for (c in listOf(ApiErrorCode.TOKEN_INVALID, ApiErrorCode.TOKEN_EXPIRED, ApiErrorCode.VALIDATION_FAILED, ApiErrorCode.UNAUTHENTICATED)) {
            val r = s.pairingFailedWith(ApiException(c, 401))
            assertEquals(c.name, AuthStep.SignIn, r.step)
            assertEquals(c.name, PairingIssue.Rejected, r.pairingIssue)
            assertNull(r.error)
        }
        for (c in listOf(ApiErrorCode.NETWORK, ApiErrorCode.TIMEOUT, ApiErrorCode.RATE_LIMITED, ApiErrorCode.INTERNAL)) {
            val r = s.pairingFailedWith(ApiException(c, 0))
            assertTrue(c.name, r.step is AuthStep.PairConfirm)
            assertEquals(c, r.error)
            assertFalse(r.busy)
            assertNull(r.pairingIssue)
        }
    }

    @Test
    fun theNextActionClearsTheReason() {
        val s = AuthUiState(pairingIssue = PairingIssue.Rejected)
        assertNull(s.started().pairingIssue)
        assertNull(s.rejected(mapOf(Field.EMAIL to AuthValidation.Issue.EMPTY)).pairingIssue)
    }

    @Test
    fun theCodeNeverShowsInToString() {
        val ready = PairingScan.Ready(code, PairingTarget.CurrentServer)
        val scanned = ScannedPairing(code, PairingTarget.CurrentServer, 0)
        for (text in listOf(ready.toString(), scanned.toString(), AuthStep.PairConfirm(scanned).toString(), PairingRequest(code).toString(), confirmed(0).toString())) {
            assertFalse(text, text.contains("dz_pair_"))
            assertFalse(text, text.contains(code.takeLast(10)))
        }
    }

    // ---- the request ----

    private fun source(t: FakeTransport) = HttpAuthSource(
        ApiClient(config = { ApiConfig.forRegion(Region.EU) }, transport = t, accessToken = { "tok" }, company = { "org-1" }),
    )

    @Test
    fun pairPostsOnlyTheCodeWithoutBearerOrCompany() = runBlocking {
        val t = FakeTransport { reply(200, SESSION_JSON) }
        val session = source(t).pair(code)
        val r = t.requests.single()
        assertEquals("POST", r.method)
        assertEquals("https://app.dozor.run/api/v1/auth/pairing", r.url)
        assertEquals("""{"code":"$code"}""", r.body)
        assertFalse(r.headers.containsKey("Authorization"))
        assertFalse(r.headers.containsKey("X-Dozor-Org"))
        assertTrue(r.headers.getValue("X-Dozor-Client").startsWith("android"))
        assertEquals("u-1", session.user.id)
        assertEquals("ref-1", session.tokens.refreshToken)
    }

    @Test
    fun aPairingAnswerWithoutTokensIsMalformed() {
        val t = FakeTransport { reply(200, """{"user":{"id":"u","email":"a@b.test"}}""") }
        try {
            runBlocking { source(t).pair(code) }
            fail()
        } catch (e: ApiException) {
            assertEquals(ApiErrorCode.MALFORMED_RESPONSE, e.code)
        }
    }

    @Test
    fun aRefusedCodeIsNotRetriedAsASessionRefresh() {
        var refreshes = 0
        val t = FakeTransport { reply(401, """{"error":{"code":"token_invalid","message":"x"}}""") }
        val client = ApiClient(config = { ApiConfig.forRegion(Region.RU) }, transport = t, onUnauthorized = { refreshes += 1; true })
        try {
            runBlocking { HttpAuthSource(client).pair(code) }
            fail()
        } catch (e: ApiException) {
            assertEquals(ApiErrorCode.TOKEN_INVALID, e.code)
        }
        assertEquals(1, t.requests.size)
        assertEquals(0, refreshes)
    }

    // ---- no camera permission ----

    @Test
    fun theManifestHoldsNoCameraPermission() {
        val xml = File("src/main/AndroidManifest.xml").readText().replace(Regex("(?s)<!--.*?-->"), "")
        val camera = Regex("<uses-permission[^>]*android\\.permission\\.CAMERA[^>]*>").findAll(xml).map { it.value }.toList()
        assertEquals(1, camera.size)
        assertTrue(camera.single(), camera.single().contains("tools:node=\"remove\""))
        // T-445 (lint PermissionImpliesUnsupportedChromeOsHardware): the only feature named is the camera, and it is never required,
        // so a device without a camera can still install the app.
        val features = Regex("<uses-feature[^>]*>").findAll(xml).map { it.value }.toList()
        assertEquals(1, features.size)
        assertTrue(features.single(), features.single().contains("android:name=\"android.hardware.camera\""))
        assertTrue(features.single(), features.single().contains("android:required=\"false\""))
        assertFalse(xml.contains("android:required=\"true\""))
    }
}
