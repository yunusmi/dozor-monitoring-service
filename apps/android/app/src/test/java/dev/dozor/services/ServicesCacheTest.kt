package dev.dozor.services

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** M3 as it is kept offline. */
class ServicesCacheTest {
    private val prod = ServiceEnvironment("e-1", "production", "prod")
    private val stage = ServiceEnvironment("e-2", "staging", "stage")

    private fun service(id: String, health: ServiceHealth = ServiceHealth.OK) = ServiceItem(
        id = id,
        name = "gateway",
        type = "http",
        ownerTeam = "platform",
        health = health,
        envs = listOf(ServiceEnvAddress("e-1", "https://user:secret@gw.internal", enabled = true), ServiceEnvAddress("e-2", null, enabled = false)),
        deps = listOf(ServiceDependency("s-db", confirmed = false)),
    )

    @Test
    fun theListComesBackInItsOrderWithoutBaseUrls() {
        val items = listOf(service("s-1", ServiceHealth.CRITICAL), service("s-2"))
        val back = ServicesCache.restore(ServicesCache.snapshotOf(listOf(prod, stage), "e-2", items))!!
        assertEquals(listOf(prod, stage), back.environments)
        assertEquals("e-2", back.envId)
        assertEquals(items.map { it.copy(envs = it.envs.map { e -> e.copy(baseUrl = null) }) }, back.items)
    }

    @Test
    fun aBaseUrlIsNeverWritten() {
        val snapshot = ServicesCache.snapshotOf(listOf(prod), "e-1", listOf(service("s-1")))
        val text = kotlinx.serialization.json.Json.encodeToString(ServicesSnapshot.serializer(), snapshot)
        assertEquals(false, text.contains("gw.internal"))
        assertEquals(false, text.contains("secret"))
    }

    @Test
    fun aSnapshotThatDoesNotNameOneOfItsEnvironmentsIsNotShown() {
        // Its services would be shown under the wrong pill.
        assertNull(ServicesCache.restore(ServicesCache.snapshotOf(listOf(prod), null, listOf(service("s-1")))))
        assertNull(ServicesCache.restore(ServicesSnapshot(environments = listOf(CachedEnvironment("e-1")), envId = "e-9")))
    }

    @Test
    fun unsafeIdsAreDroppedAndUnknownHealthIsNoData() {
        val snapshot = ServicesSnapshot(
            environments = listOf(CachedEnvironment("e-1", "prod"), CachedEnvironment("e/1")),
            envId = "e-1",
            items = listOf(
                CachedService("s-1", health = "exploded", envIds = listOf("e-1", "../e"), envEnabled = listOf(false)),
                CachedService("s 2"),
            ),
        )
        val back = ServicesCache.restore(snapshot)!!
        assertEquals(listOf("e-1"), back.environments.map { it.id })
        val only = back.items.single()
        assertEquals(ServiceHealth.NO_DATA, only.health) // never claim health that was not reported
        assertEquals(listOf(ServiceEnvAddress("e-1", null, enabled = false)), only.envs)
        assertEquals("s-1", only.name) // a blank name shows the id, like a live answer
    }

    @Test
    fun theListIsCutAtTheBound() {
        val many = (1..ServicesCache.MAX_ITEMS + 1).map { service("s-$it") }
        assertEquals(ServicesCache.MAX_ITEMS, ServicesCache.snapshotOf(listOf(prod), "e-1", many).items.size)
        val exactly = many.take(ServicesCache.MAX_ITEMS)
        assertEquals(ServicesCache.MAX_ITEMS, ServicesCache.restore(ServicesCache.snapshotOf(listOf(prod), "e-1", exactly))!!.items.size)
    }
}
