package dev.dozor.core.storage

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.fail
import org.junit.Test
import java.security.GeneralSecurityException

class ResilientSecretBoxTest {
    @Test
    fun aFirstFailureResetsKeyMaterialAndRebuildsOnce() {
        var builds = 0
        var resets = 0
        val box = ResilientSecretBox(
            build = {
                builds += 1
                if (builds == 1) throw GeneralSecurityException("invalidated key") else FakeSecretBox()
            },
            reset = { resets += 1 },
        )
        val plain = "x".toByteArray()
        assertArrayEquals(plain, box.decrypt(box.encrypt(plain, byteArrayOf(1)), byteArrayOf(1)))
        assertEquals(2, builds)
        assertEquals(1, resets)
    }

    @Test
    fun aHealthyBuildIsNeverReset() {
        var resets = 0
        val box = ResilientSecretBox(build = { FakeSecretBox() }, reset = { resets += 1 })
        box.encrypt(byteArrayOf(1), byteArrayOf())
        box.encrypt(byteArrayOf(2), byteArrayOf())
        assertEquals(0, resets)
    }

    @Test
    fun aSecondFailurePropagatesAfterResettingAgain() {
        var resets = 0
        val box = ResilientSecretBox(build = { throw GeneralSecurityException("still broken") }, reset = { resets += 1 })
        try {
            box.encrypt(byteArrayOf(1), byteArrayOf())
            fail()
        } catch (e: GeneralSecurityException) {
            assertEquals("still broken", e.message)
        }
        assertEquals(2, resets) // once before the retry, once more so no half-built key material stays behind
    }

    @Test
    fun aFailingSecondResetDoesNotHideTheBuildFailure() {
        var resets = 0
        val box = ResilientSecretBox(
            build = { throw GeneralSecurityException("still broken") },
            reset = {
                resets += 1
                if (resets == 2) throw IllegalStateException("reset failed")
            },
        )
        try {
            box.encrypt(byteArrayOf(1), byteArrayOf())
            fail()
        } catch (e: GeneralSecurityException) {
            assertEquals("still broken", e.message)
        }
    }
}
