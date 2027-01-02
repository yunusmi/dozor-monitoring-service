package dev.dozor.core.company

import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/** The demo companies: two (the picker shows), names that match the fake schedule, and the API's "not found" for a company left. */
class FakeCompanySourceTest {
    private val fake = FakeCompanySource()

    @Test
    fun theDemoHasTwoCompaniesSoThePickerShows() = runBlocking {
        val store = CompanyStore(fake, InMemoryCompanyChoiceStore(), scope = CoroutineScope(Dispatchers.Unconfined))
        store.started("ru", "u-1")
        assertEquals(CompanyState.Choose(FakeCompanySource.DEFAULT_COMPANIES), store.state.value)
        store.select(FakeCompanySource.DEFAULT_COMPANIES[1].id)
        assertEquals("CompanyApp", (store.state.value as CompanyState.Ready).company.name)
    }

    @Test
    fun theDemoPeopleAreThoseOfTheFakeSchedule() = runBlocking {
        val names = MemberDirectory(fake, { FakeCompanySource.DEFAULT_COMPANIES[0].id }).names()
        assertEquals(setOf("u-1", "u-2", "u-3"), names.keys)
    }

    @Test
    fun aCompanyLeftIsNotFoundAndTheStoreNoticesIt() = runBlocking {
        val store = CompanyStore(fake, InMemoryCompanyChoiceStore(), scope = CoroutineScope(Dispatchers.Unconfined))
        store.started("ru", "u-1")
        val companyApp = FakeCompanySource.DEFAULT_COMPANIES[1]
        store.select(companyApp.id)
        fake.companies = listOf(FakeCompanySource.DEFAULT_COMPANIES[0])
        try {
            fake.members(companyApp.id)
            fail("must be not found")
        } catch (e: ApiException) {
            assertEquals(ApiErrorCode.NOT_FOUND, e.code)
        }
        store.recheckSoon()
        assertEquals(CompanyNotice.Lost("CompanyApp"), store.notice.value)
        assertEquals("Acme", (store.state.value as CompanyState.Ready).company.name)
    }

    @Test
    fun offlineFailsLikeALostConnection() = runBlocking {
        fake.offline = true
        try {
            fake.companies()
            fail("must fail")
        } catch (e: ApiException) {
            assertEquals(ApiErrorCode.NETWORK, e.code)
        }
        assertTrue(fake.companyReads == 0)
    }
}
