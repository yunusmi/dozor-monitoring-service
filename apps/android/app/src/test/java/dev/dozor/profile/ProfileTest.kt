package dev.dozor.profile

import dev.dozor.core.api.ApiJson
import dev.dozor.core.api.ApiUser
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ProfileTest {
    private val me = ProfileMe("u-1", "a@b.test", "Anna", "ru", "Europe/Moscow", null)

    @Test
    fun nameRulesFollowTheContract() {
        assertEquals(ProfileValidation.Issue.NAME_EMPTY, ProfileValidation.name("   "))
        assertEquals(ProfileValidation.Issue.NAME_TOO_LONG, ProfileValidation.name("x".repeat(121)))
        assertEquals(ProfileValidation.Issue.NAME_CHARS, ProfileValidation.name("Anna\u0007"))
        assertNull(ProfileValidation.name("x".repeat(120)))
        assertNull(ProfileValidation.name("  \u0410\u043d\u043d\u0430 K.  "))
    }

    @Test
    fun onlyRuAndEnAreLanguages() {
        assertNull(ProfileValidation.locale("ru"))
        assertNull(ProfileValidation.locale("en"))
        assertEquals(ProfileValidation.Issue.LOCALE, ProfileValidation.locale("de"))
        assertEquals(ProfileValidation.Issue.LOCALE, ProfileValidation.locale(""))
    }

    @Test
    fun timeZonesAreRegionNamesPlusUtc() {
        assertNull(ProfileValidation.timezone("Europe/Berlin"))
        assertNull(ProfileValidation.timezone("UTC"))
        assertEquals(ProfileValidation.Issue.TIMEZONE, ProfileValidation.timezone("Mars/Base"))
        assertEquals(ProfileValidation.Issue.TIMEZONE, ProfileValidation.timezone("Etc/GMT+5"))
        assertEquals(ProfileValidation.Issue.TIMEZONE, ProfileValidation.timezone(""))
        assertTrue(TimeZones.list().contains("Asia/Yekaterinburg"))
    }

    @Test
    fun zoneSearchIgnoresCaseAndSpaces() {
        assertTrue(TimeZones.search("new york").contains("America/New_York"))
        assertTrue(TimeZones.search("BERLIN").contains("Europe/Berlin"))
        assertEquals(TimeZones.list(), TimeZones.search("  "))
        assertTrue(TimeZones.search("zzzzqq").isEmpty())
    }

    @Test
    fun diffHoldsOnlyWhatChangedAndTrimsTheName() {
        assertTrue(ProfileValidation.diff(me, " Anna ", "ru", "Europe/Moscow").isEmpty)
        val c = ProfileValidation.diff(me, "Anna B.", "en", "Europe/Moscow")
        assertEquals("Anna B.", c.name)
        assertEquals("en", c.locale)
        assertNull(c.timezone)
        assertFalse(c.isEmpty)
    }

    @Test
    fun aPersonWithoutANameCanSetOne() {
        val c = ProfileValidation.diff(me.copy(name = null), "Anna", "ru", "Europe/Moscow")
        assertEquals("Anna", c.name)
        assertTrue(ProfileValidation.diff(me.copy(name = null), "", "ru", "Europe/Moscow").isEmpty)
    }

    @Test
    fun theBodyHasExactlyTheChangedKeys() {
        assertEquals("{}", ProfileChange().toJson().toString())
        assertEquals("""{"name":"A","timezone":"UTC","locale":"en"}""", ProfileChange("A", "UTC", "en").toJson().toString())
    }

    @Test
    fun meIsReadTolerantly() {
        val m = ApiJson.instance.decodeFromString(ApiMe.serializer(), """{"id":"u-1","email":"a@b.test","name":null,"locale":"de","extra":{"x":1}}""").toDomain()
        assertNull(m.name)
        assertEquals("ru", m.locale) // an unknown language is shown as the default, never breaks the form
        assertEquals("UTC", m.timezone)
        assertEquals(false, m.mfaEnabled)
    }

    @Test
    fun theSessionUserSeedsTheFormWithoutKnowingTwoFactor() {
        val p = ApiUser("u-9", "x@y.test", "  ", "en", "UTC").toProfile()
        assertNull(p.name)
        assertNull(p.mfaEnabled)
        assertEquals("en", p.locale)
    }

    @Test
    fun initialsComeFromTheNameOrTheEmail() {
        assertEquals("AB", initials("Anna Bell"))
        assertEquals("A", initials("anna"))
        assertEquals("AB", initials("anna.bell@x.test"))
        assertEquals("?", initials("  "))
        assertEquals("?", initials("@."))
    }

    @Test
    fun theViewerKeepsOnlyTheActiveSession() = kotlinx.coroutines.runBlocking {
        val v = ViewerProfile()
        assertFalse(v.set(me)) // nobody signed in
        v.started("ru", "u-1")
        assertFalse(v.set(me.copy(id = "u-2")))
        assertTrue(v.set(me))
        assertEquals("Anna", v.me.value?.name)
        v.ended()
        assertNull(v.me.value)
        assertFalse(v.set(me)) // a late answer after sign-out is refused
    }
}
