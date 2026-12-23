package dev.dozor.shell

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** T-445: the saved state of the shell outlives M8 and the 2FA setup, but not a change of company or account. */
class ShellStateKeyTest {
    @Test
    fun oneKeyPerAccountAndCompany() {
        assertEquals(ShellStateKey.of("u-1", "c-1"), ShellStateKey.of("u-1", "c-1"))
        assertNotEquals(ShellStateKey.of("u-1", "c-1"), ShellStateKey.of("u-1", "c-2"))
        assertNotEquals(ShellStateKey.of("u-1", "c-1"), ShellStateKey.of("u-2", "c-1"))
        assertNotEquals(ShellStateKey.of("u-1", "c-1"), ShellStateKey.of("u-1", null))
        assertEquals(ShellStateKey.of("u-1", null), ShellStateKey.of("u-1", null))
    }

    @Test
    fun theSameKeyAgainDropsNothing() {
        // Opening and closing M8 keeps the key: the tab chosen before comes back.
        val keys = ShellStateKey.Tracker()
        val a = ShellStateKey.of("u-1", "c-1")
        assertNull(keys.enter(a))
        assertNull(keys.enter(a))
    }

    @Test
    fun anotherCompanyDropsTheStateOfTheOneLeft() {
        val keys = ShellStateKey.Tracker()
        val a = ShellStateKey.of("u-1", "c-1")
        val b = ShellStateKey.of("u-1", "c-2")
        assertNull(keys.enter(a))
        assertEquals(a, keys.enter(b))
        // Back to the first company: a fresh shell, and the second one's state goes.
        assertEquals(b, keys.enter(a))
    }

    @Test
    fun noCompanyIsAKeyOfItsOwn() {
        val keys = ShellStateKey.Tracker()
        val none = ShellStateKey.of("u-1", null)
        val a = ShellStateKey.of("u-1", "c-1")
        assertNull(keys.enter(none))
        assertEquals(none, keys.enter(a))
        assertEquals(a, keys.enter(none))
    }
}
