package dev.dozor.profile

import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class FakeProfileSourceTest {
    private var current = ProfileMe("u-1", "a@b.test", "Anna", "ru", "Europe/Moscow", null)
    private val source = FakeProfileSource({ current })

    @Test
    fun aChangeIsKeptAndTheOtherFieldsStay() = runBlocking {
        val me = source.update(ProfileChange(timezone = "Asia/Yekaterinburg"))
        assertEquals("Asia/Yekaterinburg", me.timezone)
        assertEquals("Anna", me.name)
        assertEquals("Asia/Yekaterinburg", source.me().timezone)
        assertEquals(false, source.me().mfaEnabled)
    }

    @Test
    fun theSameRulesAsTheContractApply() {
        for (bad in listOf(ProfileChange(name = " "), ProfileChange(locale = "de"), ProfileChange(timezone = "Mars/Base"))) {
            try {
                runBlocking { source.update(bad) }
                fail("accepted: $bad")
            } catch (e: ApiException) {
                assertEquals(ApiErrorCode.VALIDATION_FAILED, e.code)
            }
        }
        assertTrue(source.changes.isEmpty())
    }

    @Test
    fun anotherPersonStartsFromTheirOwnData() = runBlocking {
        source.update(ProfileChange(name = "Changed"))
        current = ProfileMe("u-2", "b@b.test", "Boris", "en", "UTC", null)
        assertEquals("Boris", source.me().name)
    }
}
