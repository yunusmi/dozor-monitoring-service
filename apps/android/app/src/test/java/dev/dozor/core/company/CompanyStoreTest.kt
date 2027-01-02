package dev.dozor.core.company

import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.yield
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The company of the session: choice, persistence per account, lost membership, generation, late answers. */
class CompanyStoreTest {
    private val acme = Company("a1", "Acme", "acme", "Europe/Moscow", CompanyRole.ENGINEER)
    private val companyApp = Company("b2", "CompanyApp", "companyapp", "Europe/Moscow", CompanyRole.ADMIN)
    private val zeta = Company("c3", "Zeta", "zeta", "UTC", CompanyRole.VIEWER)

    /** A scripted `/me/orgs`: answers [list], or waits on [gate] when one is set, or fails with [failure]. */
    private inner class Source : CompanySource {
        var list: List<Company> = listOf(acme, companyApp)
        var failure: ApiException? = null
        var gate: CompletableDeferred<List<Company>>? = null
        var reads = 0

        override suspend fun companies(): CompanyList {
            reads += 1
            gate?.let { return CompanyList(it.await(), false) }
            failure?.let { throw it }
            return CompanyList(list, false)
        }

        override suspend fun members(companyId: String): List<CompanyMember> = emptyList()
    }

    private val source = Source()
    private val choices = InMemoryCompanyChoiceStore()
    private var now = 1_000_000L
    private var left = 0
    private val store = CompanyStore(source, choices, { now }, CoroutineScope(Dispatchers.Unconfined), onLeft = { left += 1 })

    private fun start(user: String = "u-1") = runBlocking { store.started("ru", user) }

    private fun ready(): CompanyState.Ready = store.state.value as CompanyState.Ready

    @Test
    fun oneCompanyIsChosenByItselfAndRemembered() {
        source.list = listOf(acme)
        start()
        assertEquals(acme, ready().company)
        assertEquals("a1", store.currentId())
        assertEquals(StoredChoice("ru|u-1", "a1", "Acme"), choices.read())
        assertEquals(0, left)
    }

    @Test
    fun severalCompaniesWithoutAChoiceAskThePersonAndNothingIsCurrent() = runBlocking {
        start()
        assertEquals(CompanyState.Choose(listOf(acme, companyApp)), store.state.value)
        assertNull(store.currentId())
        val before = store.generation.value
        store.select("b2")
        assertEquals(companyApp, ready().company)
        assertEquals("b2", store.currentId())
        assertEquals("b2", choices.read()?.companyId)
        assertTrue(store.generation.value > before)
        assertEquals(0, left) // nothing was shown for another company yet
    }

    @Test
    fun anIdThatIsNotInTheListIsIgnored() = runBlocking {
        start()
        store.select("zz")
        assertTrue(store.state.value is CompanyState.Choose)
        assertNull(store.currentId())
    }

    @Test
    fun theStoredChoiceOfThisAccountIsKeptAndAnotherAccountsIsNot() {
        choices.write(StoredChoice("ru|u-1", "b2", "CompanyApp"))
        start("u-1")
        assertEquals(companyApp, ready().company)
        runBlocking { store.ended() }
        start("u-9") // another account on the same phone: never inherits the choice
        assertTrue(store.state.value is CompanyState.Choose)
        assertNull(store.currentId())
        assertEquals("ru|u-1", choices.read()?.owner) // the slot is overwritten only when u-9 chooses
    }

    @Test
    fun theSameUserInAnotherRegionIsAnotherAccount() {
        choices.write(StoredChoice("eu|u-1", "b2", "CompanyApp"))
        start("u-1")
        assertTrue(store.state.value is CompanyState.Choose)
    }

    @Test
    fun switchingMovesTheGenerationAndClearsWhatIsKeptOutsideOnce() = runBlocking {
        start()
        store.select("a1")
        val g = store.generation.value
        store.select("b2")
        assertEquals(g + 1, store.generation.value)
        assertEquals(1, left)
        store.select("b2") // the same one again: nothing moves
        assertEquals(g + 1, store.generation.value)
        assertEquals(1, left)
    }

    @Test
    fun aLostMembershipDropsTheChoiceSaysSoAndAsksAgain() = runBlocking {
        source.list = listOf(acme, companyApp, zeta)
        start()
        store.select("b2")
        val g = store.generation.value
        source.list = listOf(acme, zeta)
        store.load()
        assertEquals(CompanyNotice.Lost("CompanyApp"), store.notice.value)
        assertEquals(CompanyState.Choose(listOf(acme, zeta)), store.state.value)
        assertNull(store.currentId())
        assertNull(choices.read())
        assertTrue(store.generation.value > g)
        assertEquals(1, left)
        store.consumeNotice()
        assertNull(store.notice.value)
    }

    @Test
    fun aLostMembershipWithOneCompanyLeftMovesToItAndSaysSo() = runBlocking {
        start()
        store.select("b2")
        source.list = listOf(acme)
        store.load()
        assertEquals(CompanyNotice.Lost("CompanyApp"), store.notice.value)
        assertEquals(acme, ready().company)
        assertEquals("a1", choices.read()?.companyId)
        assertEquals(1, left)
    }

    @Test
    fun aStoredChoiceThatIsGoneAtStartIsNamedFromTheStore() {
        choices.write(StoredChoice("ru|u-1", "gone", "Old Co"))
        start()
        assertEquals(CompanyNotice.Lost("Old Co"), store.notice.value)
        assertTrue(store.state.value is CompanyState.Choose)
        assertNull(choices.read())
    }

    @Test
    fun theLastCompanyLostLeavesNoCompany() = runBlocking {
        source.list = listOf(acme)
        start()
        source.list = emptyList()
        store.load()
        assertEquals(CompanyState.NoCompany, store.state.value)
        assertNull(store.currentId())
        assertEquals(CompanyNotice.Lost("Acme"), store.notice.value)
    }

    @Test
    fun noCompanyAtAll() {
        source.list = emptyList()
        start()
        assertEquals(CompanyState.NoCompany, store.state.value)
        assertNull(store.notice.value)
    }

    @Test
    fun aRenameOrRoleChangeKeepsTheScope() = runBlocking {
        source.list = listOf(acme)
        start()
        val g = store.generation.value
        source.list = listOf(acme.copy(name = "Acme Inc", role = CompanyRole.ADMIN))
        store.load()
        assertEquals("Acme Inc", ready().company.name)
        assertEquals(CompanyRole.ADMIN, ready().company.role)
        assertEquals(g, store.generation.value)
        assertEquals("Acme Inc", choices.read()?.companyName)
    }

    @Test
    fun aFailedFirstReadIsShownAndARetryRecovers() = runBlocking {
        source.failure = ApiException(ApiErrorCode.NETWORK)
        start()
        assertEquals(CompanyState.Failed(ApiErrorCode.NETWORK), store.state.value)
        assertNull(store.currentId())
        source.failure = null
        store.ensureLoaded()
        assertTrue(store.state.value is CompanyState.Choose)
    }

    @Test
    fun aFailedReRead_offline_keepsTheChosenCompany() = runBlocking {
        start()
        store.select("a1")
        source.failure = ApiException(ApiErrorCode.NETWORK)
        store.load()
        assertEquals(acme, ready().company)
        assertEquals("a1", store.currentId())
        assertNull(store.notice.value)
    }

    @Test
    fun signOutForgetsTheCompanyButKeepsTheRememberedChoice() = runBlocking {
        start()
        store.select("a1")
        val g = store.generation.value
        store.ended()
        assertEquals(CompanyState.SignedOut, store.state.value)
        assertNull(store.currentId())
        assertTrue(store.generation.value > g)
        assertEquals("a1", choices.read()?.companyId)
        store.load() // nobody signed in: nothing is asked
        assertEquals(CompanyState.SignedOut, store.state.value)
    }

    @Test
    fun anAnswerForAnEndedSessionIsDropped() = runBlocking {
        val gate = CompletableDeferred<List<Company>>()
        source.gate = gate
        start("u-1") // its read waits on the gate
        store.ended()
        source.gate = null
        source.list = listOf(zeta)
        start("u-2")
        assertEquals(zeta, ready().company)
        gate.complete(listOf(acme)) // u-1's late answer
        yield()
        assertEquals(zeta, ready().company)
        assertEquals("c3", store.currentId())
    }

    @Test
    fun anOlderAnswerThatArrivesLastIsDropped() = runBlocking {
        source.list = listOf(acme, companyApp)
        start()
        store.select("b2")
        val first = CompletableDeferred<List<Company>>()
        source.gate = first
        val older = async(Dispatchers.Unconfined) { store.load() } // waits
        source.gate = null
        source.list = listOf(acme, companyApp)
        store.load() // the newer answer: b2 still there
        first.complete(listOf(acme)) // the older answer says b2 is gone: must not win
        older.await()
        assertEquals(companyApp, ready().company)
        assertNull(store.notice.value)
    }

    @Test
    fun reChecksAreThrottledAndOneAtATime() = runBlocking {
        start()
        val reads = source.reads
        store.recheckSoon()
        store.recheckSoon()
        assertEquals(reads + 1, source.reads)
        now += 10_000
        store.recheckSoon()
        assertEquals(reads + 2, source.reads)
    }

    @Test
    fun enteringTheShellWhileTheFirstReadRunsAsksNothingMore() = runBlocking {
        val gate = CompletableDeferred<List<Company>>()
        source.gate = gate
        start()
        assertEquals(CompanyState.Loading, store.state.value)
        store.ensureLoaded()
        assertEquals(1, source.reads)
        gate.complete(listOf(acme))
        yield()
        assertEquals(acme, ready().company)
    }

    @Test
    fun theResolverRules() {
        assertEquals(CompanyResolver.Outcome.None, CompanyResolver.resolve(emptyList(), "a1"))
        assertEquals(CompanyResolver.Outcome.Pick(companyApp), CompanyResolver.resolve(listOf(acme, companyApp), "b2"))
        assertEquals(CompanyResolver.Outcome.Pick(acme), CompanyResolver.resolve(listOf(acme), "zz"))
        assertEquals(CompanyResolver.Outcome.Choose, CompanyResolver.resolve(listOf(acme, companyApp), "zz"))
        assertEquals(CompanyResolver.Outcome.Choose, CompanyResolver.resolve(listOf(acme, companyApp), null))
    }
}
