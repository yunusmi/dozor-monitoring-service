package dev.dozor.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * The cleartext rule lives in two XML files, so it is checked as text (unit tests run with the module as working dir):
 * the main config (release) never allows cleartext; the debug override allows it for 10.0.2.2 only.
 */
class NetworkSecurityConfigTest {
    private fun read(path: String): String {
        val file = File(path)
        assertTrue("missing $path (cwd ${File(".").absolutePath})", file.exists())
        return file.readText()
    }

    private fun stripComments(xml: String) = xml.replace(Regex("(?s)<!--.*?-->"), "")

    @Test
    fun releaseNeverAllowsCleartext() {
        val xml = stripComments(read("src/main/res/xml/network_security_config.xml"))
        assertFalse(xml.contains("cleartextTrafficPermitted=\"true\""))
        assertTrue(xml.contains("<base-config cleartextTrafficPermitted=\"false\""))
        assertFalse(xml.contains("domain-config"))
    }

    @Test
    fun debugAllowsCleartextForTheEmulatorHostOnly() {
        val xml = stripComments(read("src/debug/res/xml/network_security_config.xml"))
        assertTrue(xml.contains("<base-config cleartextTrafficPermitted=\"false\""))
        assertEquals(1, Regex("cleartextTrafficPermitted=\"true\"").findAll(xml).count())
        val domains = Regex("<domain[^>]*>([^<]*)</domain>").findAll(xml).map { it.groupValues[1].trim() }.toList()
        assertEquals(listOf("10.0.2.2"), domains)
        assertFalse(xml.contains("includeSubdomains=\"true\""))
    }

    @Test
    fun manifestPointsAtTheConfigAndDisablesBackup() {
        val xml = read("src/main/AndroidManifest.xml")
        assertTrue(xml.contains("android:networkSecurityConfig=\"@xml/network_security_config\""))
        assertTrue(xml.contains("android:allowBackup=\"false\""))
        assertFalse(xml.contains("usesCleartextTraffic"))
    }

    @Test
    fun stringsExistInBothLocalesWithTheSameKeys() {
        fun keys(path: String) = Regex("<string name=\"([a-z0-9_]+)\"").findAll(read(path)).map { it.groupValues[1] }.toSet()
        val ru = keys("src/main/res/values/strings.xml")
        val en = keys("src/main/res/values-en/strings.xml")
        assertEquals("only in ru: ${ru - en}, only in en: ${en - ru}", ru, en)
    }
}
