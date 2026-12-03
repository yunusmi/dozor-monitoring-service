package dev.dozor.auth

import org.junit.Assert.assertEquals
import org.junit.Test

class SecureFlagCounterTest {
    private val log = ArrayList<Boolean>()
    private val counter = SecureFlagCounter { log += it }

    @Test
    fun flagIsSetOnFirstHolderAndClearedOnLast() {
        counter.acquire()
        counter.acquire()
        counter.release()
        assertEquals(listOf(true), log) // still held by one screen
        counter.release()
        assertEquals(listOf(true, false), log)
    }

    @Test
    fun extraReleaseDoesNothing() {
        counter.release()
        assertEquals(emptyList<Boolean>(), log)
    }

    @Test
    fun canBeAcquiredAgainAfterRelease() {
        counter.acquire()
        counter.release()
        counter.acquire()
        assertEquals(listOf(true, false, true), log)
    }
}
