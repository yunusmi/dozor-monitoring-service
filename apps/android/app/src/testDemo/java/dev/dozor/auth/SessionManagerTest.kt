package dev.dozor.auth

import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import dev.dozor.core.api.ApiUser
import dev.dozor.core.api.MobileTokens
import dev.dozor.core.storage.InMemoryTokenStore
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SessionManagerTest {
    private var now = 1_000_000L
    private val fake = FakeAuthSource()
    private val store = InMemoryTokenStore()
    private val manager = SessionManager(fake, store, { now }, CoroutineScope(Dispatchers.Unconfined))

    private suspend fun signIn(): AuthSession {
        val s = (fake.login(FakeAuthSource.DEMO_EMAIL, FakeAuthSource.DEMO_PASSWORD) as LoginOutcome.Authenticated).session
        manager.adopt(s)
        return s
    }

    @Test
    fun startsLoadingThenSignedOutWithAnEmptyStore() = runBlocking {
        assertEquals(SessionState.Loading, manager.state.value)
        manager.restore()
        assertEquals(SessionState.SignedOut, manager.state.value)
    }

    @Test
    fun adoptStoresTheSessionAndRestoreBringsItBack() = runBlocking {
        val s = signIn()
        assertTrue(manager.state.value is SessionState.SignedIn)
        val again = SessionManager(fake, store, { now }, CoroutineScope(Dispatchers.Unconfined))
        again.restore()
        val state = again.state.value as SessionState.SignedIn
        assertEquals(s.user.email, state.user.email)
        assertEquals(s.tokens.accessToken, again.accessToken())
    }

    @Test
    fun signedOutHasNoAccessToken() = runBlocking {
        manager.restore()
        assertNull(manager.accessToken())
    }

    @Test
    fun aTokenAboutToExpireIsRefreshedBeforeUse() = runBlocking {
        val s = signIn()
        now += 880_000 // 900 s lifetime, 20 s left: inside the 30 s margin
        val token = manager.accessToken()
        assertTrue(token != s.tokens.accessToken)
        assertTrue(fake.calls.contains("refresh"))
    }

    @Test
    fun aFreshTokenIsNotRefreshed() = runBlocking {
        val s = signIn()
        now += 60_000
        assertEquals(s.tokens.accessToken, manager.accessToken())
        assertFalse(fake.calls.contains("refresh"))
    }

    @Test
    fun a401OnTheCurrentTokenRefreshesOnce_andAStaleOneJustReusesTheNewToken() = runBlocking {
        val s = signIn()
        assertTrue(manager.onUnauthorized(s.tokens.accessToken))
        val refreshed = manager.accessToken()
        assertTrue(refreshed != s.tokens.accessToken)
        // a second request that failed with the OLD token must not trigger another refresh
        assertTrue(manager.onUnauthorized(s.tokens.accessToken))
        assertEquals(1, fake.calls.count { it == "refresh" })
    }

    @Test
    fun aDeadRefreshTokenEndsTheSession() = runBlocking {
        val s = signIn()
        fake.logout(s.tokens.refreshToken) // the server forgot it
        assertFalse(manager.onUnauthorized(s.tokens.accessToken))
        assertEquals(SessionState.SignedOut, manager.state.value)
        assertNull(store.read())
    }

    @Test
    fun aNetworkFailureDuringRefreshKeepsTheSessionAndSurfacesAsNetwork() = runBlocking {
        val s = signIn()
        fake.failNextWith = ApiException(ApiErrorCode.NETWORK)
        try {
            manager.onUnauthorized(s.tokens.accessToken)
            org.junit.Assert.fail()
        } catch (e: ApiException) {
            assertEquals(ApiErrorCode.NETWORK, e.code) // not "session expired"
        }
        assertTrue(manager.state.value is SessionState.SignedIn)
        assertEquals(s.tokens.accessToken, store.read()?.accessToken)
    }

    @Test
    fun any4xxFromRefreshExceptTooManyRequestsEndsTheSession() = runBlocking {
        for (status in listOf(400, 401, 403, 404, 422)) {
            val m = SessionManager(fake, InMemoryTokenStore(), { now }, CoroutineScope(Dispatchers.Unconfined))
            val login = (fake.login(FakeAuthSource.DEMO_EMAIL, FakeAuthSource.DEMO_PASSWORD) as LoginOutcome.Authenticated).session
            m.adopt(login)
            fake.failNextWith = ApiException(ApiErrorCode.UNKNOWN, status)
            assertFalse("status $status", m.onUnauthorized(login.tokens.accessToken))
            assertEquals(SessionState.SignedOut, m.state.value)
        }
    }

    @Test
    fun tooManyRequestsOnRefreshKeepsTheSession() = runBlocking {
        val s = signIn()
        fake.failNextWith = ApiException(ApiErrorCode.RATE_LIMITED, 429)
        try {
            manager.onUnauthorized(s.tokens.accessToken)
            org.junit.Assert.fail()
        } catch (e: ApiException) {
            assertEquals(ApiErrorCode.RATE_LIMITED, e.code)
        }
        assertTrue(manager.state.value is SessionState.SignedIn)
    }

    @Test
    fun twoConcurrent401sRefreshOnlyOnce() = runBlocking {
        // A slow refresh (60 ms) on real threads: the second caller really arrives while the first one is still refreshing.
        val slow = FakeAuthSource(latencyMillis = 60)
        val m = SessionManager(slow, InMemoryTokenStore(), { now }, CoroutineScope(Dispatchers.Unconfined))
        val s = (slow.login(FakeAuthSource.DEMO_EMAIL, FakeAuthSource.DEMO_PASSWORD) as LoginOutcome.Authenticated).session
        m.adopt(s)
        val results = coroutineScope {
            listOf(
                async(Dispatchers.Default) { m.onUnauthorized(s.tokens.accessToken) },
                async(Dispatchers.Default) { m.onUnauthorized(s.tokens.accessToken) },
                async(Dispatchers.Default) { m.onUnauthorized(s.tokens.accessToken) },
            ).awaitAll()
        }
        assertEquals(listOf(true, true, true), results)
        assertEquals(1, slow.calls.count { it == "refresh" })
    }

    private class RecordingObserver : SessionObserver {
        val events = ArrayList<String>()
        override suspend fun started(region: String?, userId: String) {
            events += "started:$region:$userId"
        }

        override suspend fun ended() {
            events += "ended"
        }
    }

    @Test
    fun theObserverHearsAdoptRestoreSignOutAndAnExpiredSession() = runBlocking {
        val observer = RecordingObserver()
        val m = SessionManager(fake, store, { now }, CoroutineScope(Dispatchers.Unconfined), observer)
        val login = (fake.login(FakeAuthSource.DEMO_EMAIL, FakeAuthSource.DEMO_PASSWORD) as LoginOutcome.Authenticated).session
        m.adopt(login, "eu")
        assertEquals(listOf("started:eu:u-1"), observer.events)

        val restored = SessionManager(fake, store, { now }, CoroutineScope(Dispatchers.Unconfined), observer)
        restored.restore()
        assertEquals("started:eu:u-1", observer.events.last())

        fake.logout(login.tokens.refreshToken) // the server forgot the session: the refresh is refused
        assertFalse(m.onUnauthorized(login.tokens.accessToken))
        assertEquals("ended", observer.events.last()) // expiry closes the observer, like a sign-out

        m.adopt(login, "eu")
        m.signOut()
        assertEquals("ended", observer.events.last())
    }

    @Test
    fun anObserverThatThrowsNeitherBlocksSignInNorKeepsTheUserSignedIn() = runBlocking {
        val bad = object : SessionObserver {
            override suspend fun started(region: String?, userId: String) {
                throw IllegalStateException("queue file unreadable")
            }

            override suspend fun ended() {
                throw IllegalStateException("queue file locked")
            }
        }
        val m = SessionManager(fake, store, { now }, CoroutineScope(Dispatchers.Unconfined), bad)
        val login = (fake.login(FakeAuthSource.DEMO_EMAIL, FakeAuthSource.DEMO_PASSWORD) as LoginOutcome.Authenticated).session
        m.adopt(login)
        assertTrue(m.state.value is SessionState.SignedIn)
        m.signOut()
        assertEquals(SessionState.SignedOut, m.state.value)
        assertNull(store.read())
    }

    @Test
    fun theOfflineQueueIsBoundToTheSessionAndClearedOnSignOutAndExpiry() = runBlocking {
        val storage = dev.dozor.incidents.InMemoryQueueStorage()
        val queue = dev.dozor.incidents.queue.OfflineQueue(storage, { now })
        val server = dev.dozor.incidents.FakeIncidentsSource({ now })
        val repo = dev.dozor.incidents.IncidentsRepository(server, queue, CoroutineScope(Dispatchers.Unconfined), { now }, retryStartMillis = 3_600_000)
        val m = SessionManager(fake, store, { now }, CoroutineScope(Dispatchers.Unconfined), dev.dozor.incidents.QueueSessionObserver(queue, repo))
        val login = (fake.login(FakeAuthSource.DEMO_EMAIL, FakeAuthSource.DEMO_PASSWORD) as LoginOutcome.Authenticated).session
        m.adopt(login, "ru")
        server.offline = true
        repo.perform(dev.dozor.incidents.IncidentAction.ACK, "inc-147")
        assertEquals(1, queue.actions.value.size)
        assertTrue(storage.content != null)

        m.signOut() // sign-out: memory and file are gone
        assertTrue(queue.actions.value.isEmpty())
        assertNull(storage.content)

        // expiry does the same
        m.adopt(login, "ru")
        repo.perform(dev.dozor.incidents.IncidentAction.ACK, "inc-146")
        assertEquals(1, queue.actions.value.size)
        fake.logout(login.tokens.refreshToken)
        assertFalse(m.onUnauthorized(login.tokens.accessToken))
        assertTrue(queue.actions.value.isEmpty())
        assertNull(storage.content)
        assertFalse(queue.isOpen)
    }

    @Test
    fun theRevokeOfASignOutGoesToTheRegionOfTheEndedSession() = runBlocking {
        val login = (fake.login(FakeAuthSource.DEMO_EMAIL, FakeAuthSource.DEMO_PASSWORD) as LoginOutcome.Authenticated).session
        manager.adopt(login, "eu")
        manager.signOut()
        assertEquals("eu", fake.lastLogoutRegion) // activeRegion is already null when the revoke is sent; the session's region is used
    }

    @Test
    fun aCancelledSignOutStillClearsTheSessionAndRevokes() = runBlocking {
        val s = signIn()
        // ATOMIC: the body starts even though the job is cancelled before it runs
        val job = launch(start = CoroutineStart.ATOMIC) { manager.signOut() }
        job.cancel()
        job.join()
        assertEquals(SessionState.SignedOut, manager.state.value)
        assertNull(store.read())
        assertTrue(fake.calls.contains("logout"))
        assertNull(manager.activeRegion)
        assertEquals(ApiErrorCode.TOKEN_INVALID, (runCatching { fake.refresh(s.tokens.refreshToken) }.exceptionOrNull() as ApiException).code)
    }

    @Test
    fun signOutRevokesTheRefreshTokenThatIsCurrentAfterARefresh() = runBlocking {
        val s = signIn()
        manager.onUnauthorized(s.tokens.accessToken)
        val current = store.read()!!.refreshToken
        manager.signOut()
        assertTrue(current != s.tokens.refreshToken)
        // the rotated token was revoked, so using it fails
        assertEquals(ApiErrorCode.TOKEN_INVALID, (runCatching { fake.refresh(current) }.exceptionOrNull() as ApiException).code)
    }

    @Test
    fun theRegionIsStoredWithTheSessionAndRestored() = runBlocking {
        val login = (fake.login(FakeAuthSource.DEMO_EMAIL, FakeAuthSource.DEMO_PASSWORD) as LoginOutcome.Authenticated).session
        manager.adopt(login, "eu")
        assertEquals("eu", manager.activeRegion)
        val again = SessionManager(fake, store, { now }, CoroutineScope(Dispatchers.Unconfined))
        again.restore()
        assertEquals("eu", again.activeRegion)
        manager.signOut()
        assertNull(manager.activeRegion)
    }

    @Test
    fun signOutClearsLocallyAndRevokesOnTheServer() = runBlocking {
        val s = signIn()
        manager.signOut()
        assertEquals(SessionState.SignedOut, manager.state.value)
        assertNull(store.read())
        assertTrue(fake.calls.contains("logout"))
        assertEquals(ApiErrorCode.TOKEN_INVALID, runCatching { fake.refresh(s.tokens.refreshToken) }.exceptionOrNull().let { (it as ApiException).code })
    }

    @Test
    fun signOutStillClearsWhenTheServerIsUnreachable() = runBlocking {
        signIn()
        fake.failNextWith = ApiException(ApiErrorCode.NETWORK)
        manager.signOut()
        assertEquals(SessionState.SignedOut, manager.state.value)
        assertNull(store.read())
    }

    @Test
    fun userAndTokensRoundTripThroughTheStore() = runBlocking {
        manager.adopt(AuthSession(ApiUser("u-9", "z@z.test", null, "en", "UTC"), MobileTokens("a", "r", 60)))
        val stored = store.read()!!
        assertEquals("z@z.test", stored.email)
        assertEquals(now + 60_000, stored.accessExpiresAtMillis)
    }
}
