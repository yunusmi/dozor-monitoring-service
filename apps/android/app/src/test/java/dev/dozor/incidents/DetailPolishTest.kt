package dev.dozor.incidents

import dev.dozor.R
import dev.dozor.core.api.ApiErrorCode
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** T-445: the length limit of the D4 text fields, the reason of a refused status-page publish, the outline of a list row. */
class DetailPolishTest {
    private val smile = "\uD83D\uDE00" // one code point, two UTF-16 units

    private fun assertWellFormed(s: String) {
        var i = 0
        while (i < s.length) {
            val ch = s[i]
            if (Character.isHighSurrogate(ch)) {
                assertTrue("a high surrogate at $i is not followed by its low one", i + 1 < s.length && Character.isLowSurrogate(s[i + 1]))
                i += 2
            } else {
                assertTrue("a lone low surrogate at $i", !Character.isLowSurrogate(ch))
                i++
            }
        }
    }

    // ---- TextLimit ----

    @Test
    fun anEditWithinTheLimitIsTakenAsItIs() {
        assertEquals("abc", TextLimit.fit("ab", "abc", 5))
        assertEquals("abcde", TextLimit.fit("ab", "abcde", 5)) // exactly at the limit
        assertEquals("", TextLimit.fit("abcde", "", 5))
    }

    @Test
    fun aPasteOverTheLimitIsCutToFitNotDropped() {
        assertEquals("abcde", TextLimit.fit("", "abcdefgh", 5))
        assertEquals("ab123", TextLimit.fit("ab", "ab123456", 5))
        val pasted = "x".repeat(4500)
        assertEquals("x".repeat(4000), TextLimit.fit("", pasted, 4000))
    }

    @Test
    fun aPasteInTheMiddleKeepsTheTailAndCutsOnlyThePaste() {
        assertEquals("a12bc", TextLimit.fit("abc", "a123456bc", 5))
    }

    @Test
    fun aPasteOverASelectionReplacesIt() {
        // "bcd" selected and replaced by a long paste: the head and tail stay, the paste fills the room.
        assertEquals("a123e", TextLimit.fit("abcde", "a1234567e", 5))
    }

    @Test
    fun typingIntoAFullTextChangesNothing() {
        assertEquals("abcde", TextLimit.fit("abcde", "abXcde", 5))
        assertEquals("abcde", TextLimit.fit("abcde", "abcdeX", 5))
        assertEquals("abcde", TextLimit.fit("abcde", "Xabcde", 5))
    }

    @Test
    fun aRepeatedCharacterIsNotMistakenForTheTail() {
        // "aaa" + paste "aaa" at the end: the result is a prefix of the new text, never longer than the limit.
        val fitted = TextLimit.fit("aaa", "aaaaaa", 4)
        assertEquals("aaaa", fitted)
    }

    @Test
    fun aSurrogatePairIsNeverSplit() {
        // The room ends in the middle of the pasted emoji: it is left out whole.
        val fitted = TextLimit.fit("abcd", "abcd$smile$smile", 5)
        assertEquals("abcd", fitted)
        assertWellFormed(fitted)
        assertEquals("ab$smile", TextLimit.fit("ab", "ab$smile$smile", 5))
        // An emoji replaced by another one that shares its high surrogate: the head stops before the pair.
        val other = "\uD83D\uDE01"
        val replaced = TextLimit.fit("abc$smile", "abc$other$other", 5)
        assertWellFormed(replaced)
        assertEquals("abc$other", replaced)
        // The same with the shared half at the start of the tail.
        val tailCase = TextLimit.fit("${smile}abc", "$smile$smile${smile}abc", 6)
        assertWellFormed(tailCase)
        assertTrue(tailCase.length <= 6)
        assertTrue(tailCase.endsWith("abc"))
        // Two code points that share their LOW surrogate (U+1F400, U+1F800): the tail must not start with that half.
        val u1f400 = "\uD83D\uDC00"
        val u1f800 = "\uD83E\uDC00"
        val lowShared = TextLimit.fit("x$u1f400", "x12345$u1f800", 4)
        assertWellFormed(lowShared)
        assertEquals("x123", lowShared)
    }

    @Test
    fun theResultNeverExceedsTheLimit() {
        val olds = listOf("", "a", "abc", "abcde", "${smile}x", "x$smile")
        val news = listOf("abcdefgh", "a${smile}bcdefg", "$smile$smile$smile$smile", "zzabcdezz", "abc$smile$smile$smile")
        for (old in olds) for (new in news) for (max in 0..6) {
            if (old.length > max) continue // the field never holds more than the limit
            val fitted = TextLimit.fit(old, new, max)
            assertTrue("fit($old, $new, $max) = $fitted", fitted.length <= max)
            assertWellFormed(fitted)
        }
    }

    @Test
    fun anOldTextOverTheLimitIsCutWhole() {
        assertEquals("abc", TextLimit.fit("abcdef", "abcdefg", 3))
    }

    // ---- StatusRefusal ----

    @Test
    fun invalidStateOfAPublishSaysWhyNotThatTheIncidentChanged() {
        assertEquals(R.string.status_page_refused_state, StatusRefusal.reasonRes(ApiErrorCode.INVALID_STATE))
        assertEquals(R.string.error_conflict, ApiErrorCode.INVALID_STATE.incidentMessageRes()) // the actions keep their wording
    }

    @Test
    fun otherRefusalsKeepTheIncidentWording() {
        for (code in listOf(ApiErrorCode.CONFLICT, ApiErrorCode.FORBIDDEN, ApiErrorCode.NOT_FOUND, ApiErrorCode.VALIDATION_FAILED, ApiErrorCode.ENV_SCOPE_DENIED)) {
            assertEquals(code.name, code.incidentMessageRes(), StatusRefusal.reasonRes(code))
        }
    }

    // ---- IncidentRowLook ----

    @Test
    fun aSelectedRowHasAThickerOutlineThanACriticalOne() {
        assertEquals(IncidentRowLook.SELECTED_BORDER_DP, IncidentRowLook.borderDp(critical = true, selected = true))
        assertEquals(IncidentRowLook.SELECTED_BORDER_DP, IncidentRowLook.borderDp(critical = false, selected = true))
        assertEquals(IncidentRowLook.CRITICAL_BORDER_DP, IncidentRowLook.borderDp(critical = true, selected = false))
        assertNull(IncidentRowLook.borderDp(critical = false, selected = false))
        assertTrue(IncidentRowLook.SELECTED_BORDER_DP > IncidentRowLook.CRITICAL_BORDER_DP)
    }
}
