package dev.dozor.services

import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class FakeServicesSourceTest {
    private val source = FakeServicesSource()

    @Test
    fun productionIsFifteenOfSixteenWithOneFailing() = runBlocking {
        val prod = source.services("env-prod")
        assertEquals(16, prod.size)
        assertEquals(ServicesSummary(15, 16), ServicesSummary.of(prod))
        assertEquals("gateway", ServicesOrder.forDisplay(prod).first().name)
    }

    @Test
    fun everyDependencyPointsAtAServiceThatExists() = runBlocking {
        val prod = source.services("env-prod")
        val ids = prod.map { it.id }.toSet()
        assertTrue(prod.flatMap { it.deps }.all { it.dependsOnId in ids })
        assertTrue(prod.any { d -> d.deps.any { !it.confirmed } }) // an edge found by traffic and not confirmed yet
    }

    @Test
    fun anUnknownEnvironmentIsNotFound() {
        try {
            runBlocking { source.services("nope") }
            fail("should fail")
        } catch (e: ApiException) {
            assertEquals(ApiErrorCode.NOT_FOUND, e.code)
        }
    }

    @Test
    fun theListedEnvironmentsAreTheOnesThatLoad() = runBlocking {
        for (env in source.environments()) assertTrue(source.services(env.id).isNotEmpty())
    }
}
