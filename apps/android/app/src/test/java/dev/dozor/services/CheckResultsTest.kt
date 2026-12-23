package dev.dozor.services

import dev.dozor.core.FakeTransport
import dev.dozor.core.api.ApiClient
import dev.dozor.core.api.ApiConfig
import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import dev.dozor.core.api.ApiJson
import dev.dozor.core.api.Region
import dev.dozor.core.company.CompanyRoutes
import dev.dozor.core.reply
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonElement
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.time.Instant

/** T-398: the results of a check (wire, windows), the bars of the charts, the uptime, and the M4 chart over HTTP. */
class CheckResultsTest {
    private fun json(s: String): JsonElement = ApiJson.instance.parseToJsonElement(s)
    private fun at(iso: String) = Instant.parse(iso).toEpochMilli()
    private val hour = 3_600_000L
    private val minute = 60_000L

    private fun refused(code: ApiErrorCode, block: () -> Unit) {
        try {
            block()
            fail("expected $code")
        } catch (e: ApiException) {
            assertEquals(code, e.code)
        }
    }

    // ---- wire ----

    @Test
    fun aggregatedPointsAreReadOldestFirstAndTolerantPerRow() {
        val buckets = ResultsWire.decode(
            json(
                """{"step":"1h","next_cursor":null,"points":[
                  {"time":"2027-01-15T09:00:00Z","total":60,"failed":2,"avg_latency_ms":120.5,"p95_latency_ms":300},
                  {"time":"2027-01-15T08:00:00Z","total":60,"failed":0,"avg_latency_ms":100,"p95_latency_ms":null},
                  {"time":"2027-01-15T07:00:00Z","total":"60","failed":0},
                  {"time":"not a time","total":1,"failed":0},
                  {"time":"2027-01-15T06:00:00Z","total":5,"failed":9,"avg_latency_ms":-1,"p95_latency_ms":"x"},
                  {"time":"2027-01-15T09:00:00Z","total":1,"failed":1},
                  {"time":"2027-01-15T05:00:00Z","env_id":"e","location":"eu","ok":true,"outcome":"ok","latency_ms":3,"status":200,"error":null},
                  7, null
                ]}""",
            ),
        )
        assertEquals(listOf(at("2027-01-15T06:00:00Z"), at("2027-01-15T08:00:00Z"), at("2027-01-15T09:00:00Z")), buckets.map { it.atMillis })
        // failed is capped at total; a negative or string latency is no latency
        assertEquals(ResultBucket(at("2027-01-15T06:00:00Z"), 5, 5, null, null), buckets[0])
        assertEquals(ResultBucket(at("2027-01-15T08:00:00Z"), 60, 0, 100.0, null), buckets[1])
        // the first of two points of one bucket wins
        assertEquals(ResultBucket(at("2027-01-15T09:00:00Z"), 60, 2, 120.5, 300.0), buckets[2])
    }

    @Test
    fun anAnswerThatIsNotAPageOfPointsIsMalformed() {
        refused(ApiErrorCode.MALFORMED_RESPONSE) { ResultsWire.decode(json("""[]""")) }
        refused(ApiErrorCode.MALFORMED_RESPONSE) { ResultsWire.decode(json("""{"points":{}}""")) }
        refused(ApiErrorCode.MALFORMED_RESPONSE) { ResultsWire.decode(json("""{"items":[]}""")) }
        assertEquals(emptyList<ResultBucket>(), ResultsWire.decode(json("""{"points":[]}""")))
    }

    @Test
    fun atMostOnePageOfPointsIsRead() {
        val start = at("2027-01-01T00:00:00Z")
        val rows = (0 until ResultsWire.MAX_POINTS + 5).joinToString(",") {
            """{"time":"${Instant.ofEpochMilli(start + it * minute)}","total":1,"failed":0}"""
        }
        assertEquals(ResultsWire.MAX_POINTS, ResultsWire.decode(json("""{"points":[$rows]}""")).size)
    }

    @Test
    fun theQueryNamesTheWindowInWholeSecondsAndTheStep() {
        val q = ResultsWire.query("e1", ResultStep.HOUR, at("2027-01-15T08:00:00Z") + 999, at("2027-01-15T09:30:00Z"))
        assertEquals(mapOf("env" to "e1", "from" to "2027-01-15T08:00:00Z", "to" to "2027-01-15T09:30:00Z", "step" to "1h", "limit" to "100"), q)
        assertEquals(setOf("from", "to", "step", "limit"), ResultsWire.query(null, ResultStep.MINUTE, 0, 1000).keys)
        assertEquals("1m", ResultsWire.query("", ResultStep.MINUTE, 0, 1000)["step"])
    }

    @Test
    fun aCheckIdThatIsNotAPlainIdIsRefusedBeforeAnyRequest() {
        assertEquals("/api/v1/checks/c-1/results", ResultsWire.path("c-1"))
        for (bad in listOf("", "a/b", "../x", "a?b", "x".repeat(65))) refused(ApiErrorCode.VALIDATION_FAILED) { ResultsWire.path(bad) }
        ResultsWire.path("x".repeat(64))
    }

    // ---- windows ----

    @Test
    fun theDayWindowHas24HoursEndingWithTheCurrentHour() {
        val w = ChartWindow.day(at("2027-01-15T09:41:10Z"))
        assertEquals(at("2027-01-15T09:00:00Z"), w.lastBucket)
        assertEquals(at("2027-01-14T10:00:00Z"), w.fromMillis)
        assertEquals(24, w.starts().size)
        assertEquals(w.lastBucket, w.starts().last())
        assertTrue(w.toMillis > w.endMillis)
    }

    @Test
    fun theSparklineHas30MinutesAndAnEndExactlyOnABucketStartKeepsThatBucket() {
        val end = at("2027-01-15T09:30:00Z")
        val w = ChartWindow.sparkline(end)
        assertEquals(end, w.lastBucket)
        assertEquals(end - 29 * minute, w.fromMillis)
        assertEquals(30, w.starts().size)
        // the server's `to` is exclusive: it must lie after the last bucket start
        assertTrue(ResultsWire.iso(w.toMillis) > ResultsWire.iso(end))
    }

    // ---- bars ----

    private fun b(at: Long, total: Int, failed: Int, avg: Double?, p95: Double? = null) = ResultBucket(at, total, failed, avg, p95)

    @Test
    fun barsFollowTheWindowWithStubsForEmptyBuckets() {
        val w = ChartWindow.day(at("2027-01-15T09:41:00Z"))
        val first = w.fromMillis
        val bars = ChartBars.bars(
            listOf(
                b(first - hour, 10, 10, 999.0, 999.0), // before the window: ignored
                b(first, 10, 0, 50.0, 100.0),
                b(first + hour, 10, 0, 100.0, 200.0),
                b(first + 2 * hour, 0, 0, null), // only no_data: counts as nothing
                b(w.lastBucket, 10, 3, 10.0, 20.0),
            ),
            w, ChartBars::hourLatency, failFull = false,
        )
        assertEquals(24, bars.size)
        assertEquals(BarKind.OK, bars[0].kind)
        assertEquals(0.5f, bars[0].fraction, 0.0001f)
        assertEquals(1f, bars[1].fraction, 0.0001f) // the slowest bucket of the window is full height
        assertEquals(BarKind.NONE, bars[2].kind)
        assertEquals(ChartBars.NONE_FRACTION, bars[2].fraction)
        assertEquals(BarKind.NONE, bars[3].kind)
        // a failing hour keeps its latency height in M4 (floored at the minimum)
        assertEquals(BarKind.FAIL, bars[23].kind)
        assertEquals(0.1f, bars[23].fraction, 0.0001f)
    }

    @Test
    fun theSparklineDrawsAFailingMinuteFullHeightAndFastOnesAtTheMinimum() {
        val w = ChartWindow.sparkline(at("2027-01-15T09:30:20Z"))
        val bars = ChartBars.bars(
            listOf(b(w.fromMillis, 2, 0, 1.0), b(w.fromMillis + minute, 2, 0, 1000.0), b(w.lastBucket, 2, 1, 5.0)),
            w, ChartBars::minuteLatency, failFull = true,
        )
        assertEquals(ChartBars.MIN_FRACTION, bars[0].fraction)
        assertEquals(1f, bars[1].fraction)
        assertEquals(BarKind.FAIL, bars.last().kind)
        assertEquals(1f, bars.last().fraction)
    }

    @Test
    fun barsWithoutAnyLatencyStillShowWhatFailed() {
        val w = ChartWindow.day(at("2027-01-15T09:00:00Z"))
        val bars = ChartBars.bars(listOf(b(w.fromMillis, 3, 0, null), b(w.lastBucket, 3, 3, null)), w, ChartBars::hourLatency, failFull = false)
        assertEquals(BarKind.OK, bars.first().kind)
        assertEquals(ChartBars.MIN_FRACTION, bars.first().fraction)
        assertEquals(1f, bars.last().fraction)
        // all zero latency: no division by zero, never NaN
        val zero = ChartBars.bars(listOf(b(w.fromMillis, 1, 0, 0.0)), w, ChartBars::hourLatency, failFull = false)
        assertTrue(zero.none { it.fraction.isNaN() })
        assertEquals(24, ChartBars.bars(emptyList(), w, ChartBars::hourLatency, false).count { it.kind == BarKind.NONE })
    }

    @Test
    fun theHourChartPrefersP95() {
        assertEquals(300.0, ChartBars.hourLatency(b(0, 1, 0, 100.0, 300.0))!!, 0.0)
        assertEquals(100.0, ChartBars.hourLatency(b(0, 1, 0, 100.0, null))!!, 0.0)
        assertEquals(100.0, ChartBars.minuteLatency(b(0, 1, 0, 100.0, 300.0))!!, 0.0)
    }

    // ---- uptime ----

    @Test
    fun uptimeIsRoundedDownOverTheWindowOnly() {
        val w = ChartWindow.day(at("2027-01-15T09:41:00Z"))
        // 9999 of 10000 passed: 99.99; 1 of 100000 failed is 99.999 -> shown as 99.99, never 100
        assertEquals(9999, ChartBars.uptimeBasisPoints(listOf(b(w.fromMillis, 10_000, 1, null)), w))
        assertEquals(9999, ChartBars.uptimeBasisPoints(listOf(b(w.lastBucket, 100_000, 1, null)), w))
        assertEquals(10_000, ChartBars.uptimeBasisPoints(listOf(b(w.lastBucket, 5, 0, null)), w))
        assertEquals(0, ChartBars.uptimeBasisPoints(listOf(b(w.lastBucket, 5, 5, null)), w))
        // outside the window (exactly one bucket before the first, one after the last) does not count
        assertNull(ChartBars.uptimeBasisPoints(listOf(b(w.fromMillis - hour, 5, 5, null), b(w.lastBucket + hour, 5, 5, null)), w))
        // nothing counted: no uptime, not 100 %
        assertNull(ChartBars.uptimeBasisPoints(listOf(b(w.lastBucket, 0, 0, null)), w))
        assertNull(ChartBars.uptimeBasisPoints(emptyList(), w))
        // a broken failed > total counts as total
        assertEquals(0, ChartBars.uptimeBasisPoints(listOf(b(w.lastBucket, 2, 9, null)), w))
    }

    @Test
    fun percentUsesTheDecimalCommaInRussian() {
        assertEquals("99,93%", ChartBars.percent(9993, "ru"))
        assertEquals("99.93%", ChartBars.percent(9993, "en"))
        assertEquals("100,00%", ChartBars.percent(10_000, "ru"))
        assertEquals("0,05%", ChartBars.percent(5, "ru"))
    }

    // ---- M4 over HTTP ----

    @Test
    fun theDayChartIsReadFromTheOpenedCompany() = runBlocking {
        val opened = "11111111-1111-4111-8111-111111111111"
        val t = FakeTransport { reply(200, """{"step":"1h","next_cursor":null,"points":[{"time":"2027-01-15T09:00:00Z","total":4,"failed":1,"avg_latency_ms":10,"p95_latency_ms":20}]}""") }
        val source = HttpServicesSource(
            ApiClient(config = { ApiConfig.forRegion(Region.EU) }, transport = t, accessToken = { "acc" }, company = { "22222222-2222-4222-8222-222222222222" }),
        )
        val w = ChartWindow.day(at("2027-01-15T09:41:00Z"))
        val buckets = source.results(opened, "c1", "e1", w)
        assertEquals(1, buckets.single().failed)
        val r = t.requests.single()
        assertEquals("GET", r.method)
        assertTrue(r.url, r.url.contains("/api/v1/checks/c1/results?"))
        assertTrue(r.url, r.url.contains("step=1h") && r.url.contains("env=e1") && r.url.contains("limit=100"))
        assertEquals(opened, r.headers[CompanyRoutes.HEADER])
    }

    @Test
    fun aBadCheckIdSendsNothing() = runBlocking {
        val t = FakeTransport { reply(200, """{"points":[]}""") }
        val source = HttpServicesSource(ApiClient(config = { ApiConfig.forRegion(Region.EU) }, transport = t, accessToken = { "acc" }, company = { "o" }))
        try {
            source.results("o", "../x", null, ChartWindow.day(0))
            fail("expected a refusal")
        } catch (e: ApiException) {
            assertEquals(ApiErrorCode.VALIDATION_FAILED, e.code)
        }
        assertTrue(t.requests.isEmpty())
    }
}
