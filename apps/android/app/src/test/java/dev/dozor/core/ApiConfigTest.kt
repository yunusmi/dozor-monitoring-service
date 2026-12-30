package dev.dozor.core

import dev.dozor.core.api.ApiConfig
import dev.dozor.core.api.Region
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class ApiConfigTest {
    @Test
    fun selfHostedOriginsAreCanonicalAndScopeEveryPortSeparately() {
        val server = ApiConfig.https(" https://Monitor.Example.org:8443/ ")
        assertEquals("https://monitor.example.org:8443/api/v1/me", server.url("/api/v1/me"))
        assertTrue(server.isCustom)
        assertFalse(server.isLocal)
        val standard = ApiConfig.https("https://monitor.example.org")
        assertEquals(standard.storageId, ApiConfig.https("https://MONITOR.example.org:443/").storageId)
        assertFalse(standard.storageId == server.storageId)
        val hosted = ApiConfig.forRegion(Region.RU)
        assertFalse(hosted.isCustom)
        assertFalse(hosted.storageId == standard.storageId)
        assertEquals(hosted.storageId, ApiConfig.https("https://APP.DOZOR.RUN:443").storageId)
        assertTrue(ApiConfig.https("https://192.168.10.1").isCustom)
    }

    @Test
    fun selfHostedServersRequireAnUnambiguousHttpsOrigin() {
        listOf("", "monitor.example.org", "http://10.0.2.2", "https://", "https://user:pass@host",
            "https://host/path", "https://host/%2E", "https://host//", "https://host?", "https://host#",
            "https://host:", "https://host:0", "https://host:65536", "https://bad host", "https://a\\@b",
            "https://example.org.", "https://\u0430pp.dozor.run", "https://host:00080",
        ).forEach { input ->
            assertTrue(input, runCatching { ApiConfig.https(input) }.exceptionOrNull() is IllegalArgumentException)
        }
    }

    private fun rejects(url: String) {
        try {
            ApiConfig.local(url)
            fail("accepted $url")
        } catch (e: IllegalArgumentException) {
            // expected
        }
    }

    @Test
    fun regionsMapToTheirHostsOverHttps() {
        assertEquals("https://app.dozor.run", ApiConfig.forRegion(Region.RU).origin)
        assertEquals("https://app.dozor.run", ApiConfig.forRegion(Region.EU).origin)
        assertFalse(ApiConfig.forRegion(Region.RU).isLocal)
    }

    @Test
    fun regionWireNamesRoundTrip() {
        assertEquals(Region.EU, Region.fromWire("eu"))
        assertEquals(null, Region.fromWire("us"))
        assertEquals(null, Region.fromWire(null))
    }

    @Test
    fun localBackendIsTheEmulatorHostOnly() {
        assertEquals("http://10.0.2.2:3000", ApiConfig.local("http://10.0.2.2:3000").origin)
        assertEquals("http://10.0.2.2:3000", ApiConfig.local("http://10.0.2.2:3000/").origin)
        assertEquals("http://10.0.2.2", ApiConfig.local("http://10.0.2.2").origin)
        assertTrue(ApiConfig.local("http://10.0.2.2:3000").isLocal)
    }

    @Test
    fun localBackendRejectsAnyOtherHost() {
        rejects("http://example.com")
        rejects("http://localhost:3000")
        rejects("http://10.0.2.20:3000")
        rejects("http://10.0.2.2.evil.test")
        rejects("http://evil.test@10.0.2.2")
        rejects("http://10.0.2.2:3000/api")
        rejects("http://10.0.2.2:3000?x=1")
        rejects("ftp://10.0.2.2")
        rejects("not a url")
        rejects("")
    }

    @Test
    fun blankLocalUrlMeansTheRegionOrigin() {
        assertEquals("https://app.dozor.run", ApiConfig.of(Region.EU, null).origin)
        assertEquals("https://app.dozor.run", ApiConfig.of(Region.RU, "  ").origin)
        assertEquals("http://10.0.2.2:3000", ApiConfig.of(Region.RU, "http://10.0.2.2:3000").origin)
    }

    @Test
    fun urlJoinsPathAndEncodesQuery() {
        val c = ApiConfig.forRegion(Region.RU)
        assertEquals("https://app.dozor.run/api/v1/me", c.url("/api/v1/me"))
        assertEquals("https://app.dozor.run/api/v1/x?a=b%20c&d=%26", c.url("/api/v1/x", linkedMapOf("a" to "b c", "d" to "&")))
    }

    @Test
    fun urlRejectsPathTricks() {
        val c = ApiConfig.forRegion(Region.RU)
        for (bad in listOf("api/v1/me", "/api/../x", "//evil.test/x", "/api/v1/me?x=1", "/api#x")) {
            try {
                c.url(bad)
                fail("accepted $bad")
            } catch (e: IllegalArgumentException) {
                // expected
            }
        }
    }
}
