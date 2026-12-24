package dev.dozor.core

import dev.dozor.core.api.ApiConfig
import dev.dozor.core.api.Region
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class ApiConfigTest {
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
