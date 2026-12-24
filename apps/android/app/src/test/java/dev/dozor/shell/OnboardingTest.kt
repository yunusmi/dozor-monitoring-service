package dev.dozor.shell

import dev.dozor.alerts.DeviceAlertState
import dev.dozor.alerts.SetupIssue
import dev.dozor.core.api.Region
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class OnboardingTest {
    private fun state(
        notifications: Boolean = true,
        channel: Boolean = true,
        dnd: Boolean = true,
        fullScreen: Boolean = true,
        battery: Boolean = false,
    ) = DeviceAlertState(notifications, channel, dnd, fullScreen, battery)

    @Test
    fun criticalIsAllowedOnlyWhenAPageReallyWakesThePerson() {
        assertTrue(PermissionOnboarding.granted(PermissionRow.CRITICAL, state()))
        assertFalse(PermissionOnboarding.granted(PermissionRow.CRITICAL, state(dnd = false)))
        assertFalse(PermissionOnboarding.granted(PermissionRow.CRITICAL, state(channel = false)))
        assertFalse(PermissionOnboarding.granted(PermissionRow.CRITICAL, state(fullScreen = false)))
        assertFalse(PermissionOnboarding.granted(PermissionRow.CRITICAL, state(notifications = false)))
    }

    @Test
    fun notificationsAreTheirOwnRow() {
        assertTrue(PermissionOnboarding.granted(PermissionRow.NOTIFICATIONS, state(dnd = false, fullScreen = false)))
        assertFalse(PermissionOnboarding.granted(PermissionRow.NOTIFICATIONS, state(notifications = false)))
    }

    @Test
    fun theRowsAreTheMockupsWithoutTheCalendar() {
        assertEquals(listOf(PermissionRow.CRITICAL, PermissionRow.NOTIFICATIONS), PermissionRow.entries)
    }

    @Test
    fun theButtonFixesNotificationsFirstThenTheChannel() {
        assertEquals(SetupIssue.NOTIFICATIONS_OFF, PermissionOnboarding.nextIssue(state(notifications = false, dnd = false)))
        assertEquals(SetupIssue.NO_DND_BYPASS, PermissionOnboarding.nextIssue(state(dnd = false, fullScreen = false)))
        assertEquals(SetupIssue.NO_FULL_SCREEN, PermissionOnboarding.nextIssue(state(fullScreen = false)))
        assertEquals(SetupIssue.CRITICAL_CHANNEL_OFF, PermissionOnboarding.nextIssue(state(channel = false)))
        // Battery optimization is the profile card's business: it never holds the onboarding.
        assertNull(PermissionOnboarding.nextIssue(state(battery = true)))
        assertNull(PermissionOnboarding.nextIssue(state()))
    }

    @Test
    fun theOnboardingIsPerAccountAndRegion() {
        val a = PermissionOnboarding.key("ru", "u-1")
        assertNotEquals(a, PermissionOnboarding.key("eu", "u-1"))
        assertNotEquals(a, PermissionOnboarding.key("ru", "u-2"))
        assertEquals(a, PermissionOnboarding.key("ru", "u-1"))
        assertEquals("perm_onboarding_done:-|u-1", PermissionOnboarding.key(null, "u-1"))
    }

    @Test
    fun aSeenOnboardingIsNotShownAgain() {
        assertEquals(OnboardingStage.PERMISSIONS, PermissionOnboarding.firstStage(done = false))
        assertEquals(OnboardingStage.DONE, PermissionOnboarding.firstStage(done = true))
        assertEquals(3, PermissionOnboarding.STEPS)
    }

    @Test
    fun theServerRowShowsTheHostOfTheSession() {
        assertEquals("app.dozor.run", serverHostOf("eu", Region.RU, null))
        assertEquals("app.dozor.run", serverHostOf(null, Region.RU, null))
        assertEquals("app.dozor.run", serverHostOf("mars", Region.RU, ""))
        assertEquals("10.0.2.2:3000", serverHostOf("ru", Region.RU, "http://10.0.2.2:3000"))
        // A local URL the app refuses names no server at all.
        assertNull(serverHostOf("ru", Region.RU, "http://example.test:3000"))
        assertEquals("app.dozor.run", ServerLabel.of("https://app.dozor.run/"))
    }
}
