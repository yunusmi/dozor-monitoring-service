package dev.dozor.services

import dev.dozor.core.api.ApiErrorCode
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

/** T-398: which check M4 charts, and how answers of the chart change the state (late or foreign answers dropped). */
class ServiceChartLogicTest {
    private fun check(id: String, state: CheckState = CheckState.UP) =
        ServiceCheck(id, "http", "GET /$id", 60, emptyList(), CheckEnvs.OfService, 100, state)

    private val window = ChartWindow.day(1_800_000_000_000L)
    private val later = ChartWindow.day(1_800_000_000_000L + 3_600_000L)
    private val bucket = ResultBucket(window.lastBucket, 1, 0, 5.0, 9.0)

    @Test
    fun theFirstRowIsChartedUnlessTheTappedOneIsStillListed() {
        val checks = listOf(check("down", CheckState.DOWN), check("a"), check("b")).forDisplay()
        assertEquals("down", ServiceChartLogic.checkToChart(checks, null)?.id)
        assertEquals("b", ServiceChartLogic.checkToChart(checks, "b")?.id)
        assertEquals("down", ServiceChartLogic.checkToChart(checks, "gone")?.id)
        assertNull(ServiceChartLogic.checkToChart(emptyList(), "b"))
    }

    @Test
    fun aRereadOfTheSameCheckKeepsItsBarsAnotherCheckStartsEmpty() {
        val loaded = ServiceChartLogic.loaded(ServiceChartLogic.requested(ServiceDetailState(), "a", window), "a", window, listOf(bucket))
        val again = ServiceChartLogic.requested(loaded, "a", later)
        assertEquals(listOf(bucket), again.chart?.buckets)
        assertTrue(again.chart!!.loading)
        val other = ServiceChartLogic.requested(loaded, "b", later)
        assertNull(other.chart?.buckets)
        assertEquals("b", other.chart?.checkId)
    }

    @Test
    fun anAnswerForACheckNoLongerChartedIsDropped() {
        val s = ServiceChartLogic.requested(ServiceDetailState(), "b", window)
        assertSame(s, ServiceChartLogic.loaded(s, "a", window, listOf(bucket)))
        assertSame(s, ServiceChartLogic.failed(s, "a", ApiErrorCode.NETWORK))
        val none = ServiceDetailState()
        assertSame(none, ServiceChartLogic.loaded(none, "a", window, listOf(bucket)))
    }

    @Test
    fun aFailedReadKeepsTheBarsAndSaysSo() {
        val loaded = ServiceChartLogic.loaded(ServiceChartLogic.requested(ServiceDetailState(), "a", window), "a", window, listOf(bucket))
        val failed = ServiceChartLogic.failed(ServiceChartLogic.requested(loaded, "a", later), "a", ApiErrorCode.TIMEOUT)
        assertEquals(listOf(bucket), failed.chart?.buckets)
        assertEquals(ApiErrorCode.TIMEOUT, failed.chart?.error)
        assertEquals(false, failed.chart?.loading)
        assertNull(ServiceChartLogic.cleared(failed).chart)
    }
}
