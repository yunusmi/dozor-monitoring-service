package dev.dozor.core

import dev.dozor.core.api.ApiClient
import dev.dozor.core.api.ApiConfig
import dev.dozor.core.api.ApiPaths
import dev.dozor.core.api.Region
import dev.dozor.profile.ApiMe
import dev.dozor.profile.ProfileChange
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class ApiPatchTest {
    private fun client(t: FakeTransport) = ApiClient(
        config = { ApiConfig.forRegion(Region.EU) },
        transport = t,
        newIdempotencyKey = { "key-1" },
        accessToken = { "acc" },
    )

    @Test
    fun patchSendsOnlyTheChangedKeysWithAKeyAndABearer() {
        val t = FakeTransport { reply(200, """{"id":"u-1","email":"a@b.test","name":"Anna","locale":"en","timezone":"UTC","mfa_enabled":true,"future":1}""") }
        val me = runBlocking {
            client(t).patch(ApiPaths.ME, ProfileChange(name = "Anna", locale = "en").toJson(), JsonObject.serializer(), ApiMe.serializer())
        }
        val r = t.requests.single()
        assertEquals("PATCH", r.method)
        assertEquals("key-1", r.headers["Idempotency-Key"])
        assertEquals("Bearer acc", r.headers["Authorization"])
        assertEquals("""{"name":"Anna","locale":"en"}""", r.body)
        assertEquals("Anna", me.name)
        assertTrue(me.mfaEnabled)
    }

    @Test
    fun anUnchangedFieldIsNeverSentAsNull() {
        val body = ProfileChange(timezone = "Europe/Berlin").toJson().toString()
        assertEquals("""{"timezone":"Europe/Berlin"}""", body)
        assertFalse(body.contains("null"))
    }

    @Test
    fun scheduleIdsAreCheckedBeforeTheyReachAUrl() {
        assertEquals("/api/v1/schedules/abc-123/timeline", ApiPaths.schedule("abc-123", "/timeline"))
        for (bad in listOf("", "../x", "a/b", "a?b", "a b", "x".repeat(65))) {
            try {
                ApiPaths.schedule(bad)
                fail("accepted: $bad")
            } catch (e: IllegalArgumentException) {
                assertNotNull(e)
            }
        }
    }
}
