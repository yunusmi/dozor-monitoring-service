package dev.dozor.auth

import dev.dozor.auth.AuthValidation.Issue
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class AuthValidationTest {
    @Test
    fun emailAcceptsOrdinaryAddressesAndTrims() {
        assertNull(AuthValidation.email("anna@acme.test"))
        assertNull(AuthValidation.email("  Anna.K+tag@sub.acme.ru "))
        assertEquals("anna@acme.test", AuthValidation.normalizeEmail("  Anna@Acme.TEST "))
    }

    @Test
    fun emailRejectsBadShapes() {
        assertEquals(Issue.EMPTY, AuthValidation.email(""))
        assertEquals(Issue.EMPTY, AuthValidation.email("   "))
        for (bad in listOf("anna", "anna@", "@acme.test", "anna@acme", "an na@acme.test", "a@@b.test", "a@b.t")) {
            assertEquals(bad, Issue.EMAIL_FORMAT, AuthValidation.email(bad))
        }
        assertEquals(Issue.TOO_LONG, AuthValidation.email("a".repeat(250) + "@b.test"))
    }

    @Test
    fun newPasswordNeedsTwelveCharactersAndNotTheEmail() {
        assertEquals(Issue.EMPTY, AuthValidation.newPassword(""))
        assertEquals(Issue.TOO_SHORT, AuthValidation.newPassword("a".repeat(11)))
        assertNull(AuthValidation.newPassword("a".repeat(12)))
        assertNull(AuthValidation.newPassword("a".repeat(256)))
        assertEquals(Issue.TOO_LONG, AuthValidation.newPassword("a".repeat(257)))
        assertEquals(Issue.SAME_AS_EMAIL, AuthValidation.newPassword("anna@acme.test", "Anna@Acme.test"))
        assertNull(AuthValidation.newPassword("anna@acme.test", "someone@else.test"))
    }

    @Test
    fun loginPasswordIsNotHeldToTheNewPasswordMinimum() {
        assertNull(AuthValidation.loginPassword("short")) // an old account must not be locked out by a rule change
        assertEquals(Issue.EMPTY, AuthValidation.loginPassword(""))
        assertEquals(Issue.TOO_LONG, AuthValidation.loginPassword("a".repeat(257)))
    }

    @Test
    fun passwordsWithControlCharactersAreRejected() {
        assertEquals(Issue.INVALID_CHARS, AuthValidation.newPassword("abc\u0000defghijkl"))
        assertEquals(Issue.INVALID_CHARS, AuthValidation.loginPassword("ab\ncd"))
        assertNull(AuthValidation.newPassword("пароль с пробелами и юникодом 🙂"))
    }

    @Test
    fun sixDigitCodeToleratesSpacesButNothingElse() {
        assertNull(AuthValidation.sixDigitCode("123456"))
        assertNull(AuthValidation.sixDigitCode(" 123 456 "))
        assertEquals("123456", AuthValidation.normalizeSixDigits(" 123 456 "))
        assertEquals(Issue.EMPTY, AuthValidation.sixDigitCode(""))
        for (bad in listOf("12345", "1234567", "12345a", "12-456", "١٢٣٤٥٦")) {
            assertEquals(bad, Issue.NOT_SIX_DIGITS, AuthValidation.sixDigitCode(bad))
        }
    }

    @Test
    fun backupCodeLengthIsSixToThirtyTwo() {
        assertEquals(Issue.EMPTY, AuthValidation.backupCode(" "))
        assertEquals(Issue.TOO_SHORT, AuthValidation.backupCode("12345"))
        assertNull(AuthValidation.backupCode("abcd-efgh"))
        assertNull(AuthValidation.backupCode("a".repeat(32)))
        assertEquals(Issue.TOO_LONG, AuthValidation.backupCode("a".repeat(33)))
        assertEquals("abcd-efgh", AuthValidation.normalizeBackupCode("  abcd-efgh "))
    }
}
