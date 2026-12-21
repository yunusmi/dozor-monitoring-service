package dev.dozor.auth

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class AttemptsLeftTest {

    @Test
    fun theHeaderNameMatchesTheContract() {
        assertEquals("x-dozor-attempts-left", AttemptsLeft.HEADER)
    }

    @Test
    fun plainSmallIntegersAreRead() {
        assertEquals(0, AttemptsLeft.parse("0"))
        assertEquals(4, AttemptsLeft.parse("4"))
        assertEquals(4, AttemptsLeft.parse("04"))
        assertEquals(19, AttemptsLeft.parse("19"))
    }

    @Test
    fun theMaximumIsInclusiveAndOneMoreIsDropped() {
        assertEquals(20, AttemptsLeft.parse("20"))
        assertNull(AttemptsLeft.parse("21"))
        assertNull(AttemptsLeft.parse("99"))
    }

    @Test
    fun missingOrBlankGivesNothing() {
        assertNull(AttemptsLeft.parse(null))
        assertNull(AttemptsLeft.parse(""))
        assertNull(AttemptsLeft.parse(" "))
    }

    @Test
    fun anythingButPlainDigitsGivesNothing() {
        for (raw in listOf("-1", "+3", " 3", "3 ", "3.0", "3,5", "1e1", "0x3", "three", "NaN", "Infinity", "3\n", "4, 4")) {
            assertNull(raw, AttemptsLeft.parse(raw))
        }
    }

    @Test
    fun nonAsciiDigitsAreNotDigitsHere() {
        assertNull(AttemptsLeft.parse("\u0663")) // Arabic-Indic three
        assertNull(AttemptsLeft.parse("\uFF13")) // full-width three
    }

    @Test
    fun overLongValuesAreRejectedWithoutOverflow() {
        assertNull(AttemptsLeft.parse("100"))
        assertNull(AttemptsLeft.parse("9".repeat(40)))
        assertNull(AttemptsLeft.parse("0".repeat(3)))
    }
}
