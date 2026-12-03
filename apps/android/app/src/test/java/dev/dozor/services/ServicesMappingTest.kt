package dev.dozor.services

import dev.dozor.core.api.ApiJson
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ServicesMappingTest {
    private fun item(name: String, health: ServiceHealth) =
        ServiceItem(name, name, "http", null, health, emptyList(), emptyList())

    @Test
    fun anUnknownStateIsNoDataNeverHealthy() {
        assertEquals(ServiceHealth.NO_DATA, ServiceHealth.fromWire("brand_new"))
        assertEquals(ServiceHealth.NO_DATA, ServiceHealth.fromWire(null))
        assertEquals(ServiceHealth.CRITICAL, ServiceHealth.fromWire("critical"))
    }

    @Test
    fun aServicePageIsReadWithUnknownKeysAndMissingFields() {
        val page = ApiJson.instance.decodeFromString(
            ApiServicePage.serializer(),
            """{"items":[{"id":"s1","name":"gateway","type":"http","owner_team":"","managed_by":null,"created_at":"x",
                "envs":[{"env_id":"e1","base_url":null,"enabled":false,"more":1}],
                "deps":[{"depends_on_id":"s2","source":"traffic","confirmed":false}]},{"id":"s2"}],"next_cursor":"c1"}""",
        )
        assertEquals("c1", page.nextCursor)
        val first = page.items[0].toDomain(ServiceHealth.OK)
        assertNull(first.ownerTeam)
        assertFalse(first.envs.single().enabled)
        assertFalse(first.deps.single().confirmed)
        val second = page.items[1].toDomain(ServiceHealth.NO_DATA)
        assertEquals("s2", second.name)
        assertEquals("http", second.type)
    }

    @Test
    fun theGraphGivesStatesAndToleratesNodesWithoutOne() {
        val g = ApiJson.instance.decodeFromString(
            ApiServiceGraph.serializer(),
            """{"nodes":[{"id":"a","name":"x","type":"http","state":"warning"},{"id":"b"}],"edges":[]}""",
        )
        assertEquals(listOf("warning", null), g.nodes.map { it.state })
    }

    @Test
    fun theSummaryCountsOnlyHealthyOnes() {
        val s = ServicesSummary.of(listOf(item("a", ServiceHealth.OK), item("b", ServiceHealth.OK), item("c", ServiceHealth.CRITICAL), item("d", ServiceHealth.MAINTENANCE)))
        assertEquals(2, s.ok)
        assertEquals(4, s.total)
        assertFalse(s.allOk)
        assertTrue(ServicesSummary.of(listOf(item("a", ServiceHealth.OK))).allOk)
        assertFalse(ServicesSummary.of(emptyList()).allOk)
    }

    @Test
    fun problemsComeFirstThenByName() {
        val sorted = ServicesOrder.forDisplay(
            listOf(item("zeta", ServiceHealth.OK), item("Beta", ServiceHealth.OK), item("m", ServiceHealth.MAINTENANCE), item("w", ServiceHealth.WARNING), item("c", ServiceHealth.CRITICAL), item("n", ServiceHealth.NO_DATA)),
        )
        assertEquals(listOf("c", "w", "n", "m", "Beta", "zeta"), sorted.map { it.name })
    }

    @Test
    fun theEnvironmentFallsBackToTheFirstOne() {
        val envs = listOf(ServiceEnvironment("e1", "production", "production"), ServiceEnvironment("e2", "staging", "staging"))
        assertEquals("e2", ServicesOrder.pickEnvironment(envs, "e2"))
        assertEquals("e1", ServicesOrder.pickEnvironment(envs, "gone"))
        assertEquals("e1", ServicesOrder.pickEnvironment(envs, null))
        assertNull(ServicesOrder.pickEnvironment(emptyList(), "e1"))
    }

    @Test
    fun anEnvironmentWithoutAKeyOrNameStillHasALabel() {
        assertEquals("e1", ApiEnvironment("e1").toDomain().name)
        assertEquals("prod", ApiEnvironment("e1", key = "prod").toDomain().name)
    }

    @Test
    fun typeLabelsAreTechnicalNames() {
        assertEquals("PostgreSQL", ServiceTypes.label("postgres"))
        assertEquals("a-new-type", ServiceTypes.label("a-new-type"))
        assertEquals(24, ServiceTypes.label("x".repeat(100)).length)
    }
}
