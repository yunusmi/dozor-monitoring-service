package dev.dozor.core

import dev.dozor.core.log.DozorLog
import dev.dozor.core.log.Redactor
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class RedactorTest {
    @After
    fun reset() {
        DozorLog.sink = null
    }

    @Test
    fun jsonSecretsAreMasked() {
        val out = Redactor.redact(SESSION_JSON + """{"password":"hunter2","code":"123456","backup_code":"abcdef12","mfa_ticket":"t-1"}""")
        for (secret in listOf("acc-1", "ref-1", "hunter2", "123456", "abcdef12", "t-1")) assertFalse(secret, out.contains(secret))
        assertTrue(out.contains("a@b.test")) // not a secret, stays readable for debugging
    }

    @Test
    fun backupCodeListsAreMasked() {
        val out = Redactor.redact("""{"backup_codes":["aaaa-1111","bbbb-2222"]}""")
        assertFalse(out.contains("aaaa"))
        assertFalse(out.contains("bbbb"))
    }

    @Test
    fun bearerHeadersAndQueryTokensAreMasked() {
        assertEquals("Authorization: Bearer ***", Redactor.redact("Authorization: Bearer abc.DEF-123_x=="))
        assertEquals("https://x.test/p?token=***&a=1", Redactor.redact("https://x.test/p?token=zzz&a=1"))
    }

    @Test
    fun otpauthUrlsAreMasked() {
        assertFalse(Redactor.redact("open otpauth://totp/Dozor:me?secret=JBSWY3DP&issuer=Dozor now").contains("JBSWY3DP"))
    }

    @Test
    fun plainTextIsUntouched() {
        assertEquals("sync finished in 120 ms", Redactor.redact("sync finished in 120 ms"))
    }

    @Test
    fun logGoesThroughTheRedactor() {
        val lines = ArrayList<String>()
        DozorLog.sink = { _, m -> lines += m }
        DozorLog.d("t", """{"refresh_token":"ref-9"}""")
        assertEquals(1, lines.size)
        assertFalse(lines[0].contains("ref-9"))
    }

    @Test
    fun logWithoutASinkIsSilent() {
        DozorLog.sink = null
        DozorLog.d("t", "anything") // must not throw
    }
}
