package dev.dozor

import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class ServerScopeTest {
    @Test
    fun aSecondWindowGetsFreshModelsEvenIfItMissesTheIntermediateServer() {
        val first = ServerModels()
        val second = ServerModels()
        val a = ServerScope()
        val b = ServerScope()
        val backToA = ServerScope()
        val firstA = first.forServer(a)
        val secondA = second.forServer(a)
        assertSame(secondA, second.forServer(a))
        assertNotSame(firstA, secondA)
        assertTrue(a.retire { true })
        val firstB = first.forServer(b)
        assertNotSame(firstA.viewModelStore, firstB.viewModelStore)
        assertTrue(b.retire { true })
        assertNotSame(firstA.viewModelStore, first.forServer(backToA).viewModelStore)
        assertNotSame(secondA.viewModelStore, second.forServer(backToA).viewModelStore)
        assertFalse(a.active)
        assertFalse(a.startAuth())
        assertFalse(b.startAuth())
        assertTrue(backToA.startAuth())
    }

    @Test
    fun authenticationPreventsSwitchingAndStaleCallbacksCannotStartAnotherRequest() {
        val scope = ServerScope()
        assertTrue(scope.startAuth())
        assertFalse(scope.startAuth())
        assertFalse(scope.retire { error("must not save while authenticating") })
        scope.finishAuth()
        assertFalse(scope.retire { false })
        assertTrue(scope.active)
        assertTrue(scope.retire { true })
        assertFalse(scope.startAuth())
        assertFalse(scope.retire { error("stale confirmation") })
    }
}
