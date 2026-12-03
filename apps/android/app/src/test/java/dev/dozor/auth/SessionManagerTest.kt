package dev.dozor.auth

import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import dev.dozor.core.api.ApiUser
import dev.dozor.core.api.MobileTokens
import dev.dozor.core.storage.InMemoryTokenStore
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
    private val manager = SessionManager(fake, store) { now }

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
        val again = SessionManager(fake, store) { now }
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
    fun aNetworkFailureDuringRefreshKeepsTheSession() = runBlocking {
        val s = signIn()
        fake.failNextWith = ApiException(ApiErrorCode.NETWORK)
        assertFalse(manager.onUnauthorized(s.tokens.accessToken))
        assertTrue(manager.state.value is SessionState.SignedIn)
        assertEquals(s.tokens.accessToken, store.read()?.accessToken)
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
