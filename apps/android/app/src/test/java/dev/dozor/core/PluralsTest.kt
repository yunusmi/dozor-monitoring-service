package dev.dozor.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * T-445: counted words go through plurals with every form the language needs (Russian one/few/many/other, English one/other), the
 * same plurals in both locales; read as text, as the string parity of [NetworkSecurityConfigTest].
 */
class PluralsTest {
    private val ru = File("src/main/res/values/strings.xml").readText().withoutComments()
    private val en = File("src/main/res/values-en/strings.xml").readText().withoutComments()

    private fun String.withoutComments() = replace(Regex("(?s)<!--.*?-->"), "")

    /** name -> quantity -> text */
    private fun plurals(xml: String): Map<String, Map<String, String>> =
        Regex("(?s)<plurals name=\"([a-z0-9_]+)\">(.*?)</plurals>").findAll(xml).associate { m ->
            m.groupValues[1] to Regex("<item quantity=\"([a-z]+)\">([^<]*)</item>").findAll(m.groupValues[2])
                .associate { it.groupValues[1] to it.groupValues[2] }
        }

    private fun string(xml: String, name: String): String =
        Regex("<string name=\"$name\">([^<]*)</string>").find(xml)?.groupValues?.get(1) ?: error("no string $name")

    @Test
    fun bothLocalesHaveTheSamePlurals() {
        assertEquals(plurals(ru).keys, plurals(en).keys)
    }

    @Test
    fun everyPluralHasTheFormsOfItsLanguage() {
        plurals(ru).forEach { (name, items) -> assertEquals(name, setOf("one", "few", "many", "other"), items.keys) }
        plurals(en).forEach { (name, items) -> assertTrue(name, items.keys.containsAll(setOf("one", "other"))) }
    }

    @Test
    fun theChartDescriptionCountsItsHoursThroughAPlural() {
        val ruHours = plurals(ru).getValue("service_chart_hours")
        assertEquals("%d час", ruHours["one"])
        assertEquals("%d часа", ruHours["few"]) // 24 часа
        assertEquals("%d часов", ruHours["many"])
        assertEquals(mapOf("one" to "%d hour", "other" to "%d hours"), plurals(en).getValue("service_chart_hours"))
        assertDescriptionTakesThePlural("service_chart_description")
    }

    @Test
    fun theSparklineDescriptionCountsItsMinutesThroughAPlural() {
        val ruMinutes = plurals(ru).getValue("spark_minutes")
        assertEquals("%d минута", ruMinutes["one"]) // 21 минута
        assertEquals("%d минуты", ruMinutes["few"])
        assertEquals("%d минут", ruMinutes["many"]) // 30 минут
        assertEquals(mapOf("one" to "%d minute", "other" to "%d minutes"), plurals(en).getValue("spark_minutes"))
        assertDescriptionTakesThePlural("spark_description")
    }

    /** The count comes in as the finished plural text (%1$s), never a bare number with a fixed word; the failing count stays %2$d. */
    private fun assertDescriptionTakesThePlural(name: String) {
        for (xml in listOf(ru, en)) {
            val description = string(xml, name)
            assertTrue(description, description.contains("%1\$s") && !description.contains("%1\$d"))
            assertTrue(description, description.contains("%2\$d"))
        }
    }
}
