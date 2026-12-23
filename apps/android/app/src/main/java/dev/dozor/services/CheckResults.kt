package dev.dozor.services

import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.longOrNull
import java.time.Instant
import java.time.OffsetDateTime
import java.time.format.DateTimeParseException

/**
 * T-398: the charts of D4 (the incident sparkline) and M4 (24 h of one check) read `GET /checks/{id}/results?env=&from=&to=&step=`
 * (contract `checks.results`). With `step` the server answers one aggregated point per bucket that has results, newest first:
 * `{time, total, failed, avg_latency_ms, p95_latency_ms}`. `total` leaves out `no_data`; the minute step has no p95 (null). A bucket
 * without any result is simply absent. Everything here is pure and tested; the screens only draw [Bar]s.
 */
enum class ResultStep(val wire: String, val millis: Long) {
    MINUTE("1m", 60_000L),
    HOUR("1h", 3_600_000L),
}

/** One aggregated point. [atMillis] is the start of its bucket. */
data class ResultBucket(val atMillis: Long, val total: Int, val failed: Int, val avgMs: Double?, val p95Ms: Double?)

object ResultsWire {
    /** One page of the contract (`MAX_RESULT_POINTS`). */
    const val MAX_POINTS = 1000

    /** Enough for both charts (31 minute or 25 hour buckets); the contract allows 1..200 per page. */
    const val LIMIT = 100
    private val SAFE_ID = Regex("^[A-Za-z0-9-]{1,64}$")

    /** `GET /checks/{id}/results`; anything but a plain id is refused before a request (status 0, `validation_failed`). */
    fun path(checkId: String): String =
        if (SAFE_ID.matches(checkId)) "/api/v1/checks/$checkId/results" else throw ApiException(ApiErrorCode.VALIDATION_FAILED, field = "params.id")

    /** The query of one window: whole seconds in UTC, `to` is exclusive on the server. */
    fun query(envId: String?, step: ResultStep, fromMillis: Long, toMillis: Long): Map<String, String> {
        val q = LinkedHashMap<String, String>()
        if (!envId.isNullOrEmpty()) q["env"] = envId
        q["from"] = iso(fromMillis)
        q["to"] = iso(toMillis)
        q["step"] = step.wire
        q["limit"] = LIMIT.toString()
        return q
    }

    fun iso(millis: Long): String = Instant.ofEpochSecond(Math.floorDiv(millis, 1000L)).toString()

    /**
     * An answer that is not `{points: [...]}` is `malformed_response`. A point the app cannot read (no time, a negative or missing count,
     * a raw point of a server that ignored `step`) is dropped; `failed` is capped at `total`. Oldest first, one point per bucket.
     */
    fun decode(element: JsonElement): List<ResultBucket> {
        val points = ((element as? JsonObject)?.get("points") as? JsonArray) ?: throw ApiException(ApiErrorCode.MALFORMED_RESPONSE)
        val seen = HashSet<Long>()
        return points.asSequence()
            .take(MAX_POINTS)
            .mapNotNull { point(it) }
            .filter { seen.add(it.atMillis) }
            .sortedBy { it.atMillis }
            .toList()
    }

    private fun point(element: JsonElement): ResultBucket? {
        val o = element as? JsonObject ?: return null
        val at = time(o["time"]) ?: return null
        val total = count(o["total"]) ?: return null
        val failed = count(o["failed"]) ?: return null
        return ResultBucket(at, total, minOf(failed, total), latency(o["avg_latency_ms"]), latency(o["p95_latency_ms"]))
    }

    private fun time(e: JsonElement?): Long? {
        val s = (e as? JsonPrimitive)?.takeIf { it.isString }?.content ?: return null
        return try {
            OffsetDateTime.parse(s).toInstant().toEpochMilli()
        } catch (ex: DateTimeParseException) {
            null
        }
    }

    private fun count(e: JsonElement?): Int? {
        val p = e as? JsonPrimitive ?: return null
        if (p.isString || p is JsonNull) return null
        val v = p.longOrNull ?: return null
        return if (v in 0..Int.MAX_VALUE) v.toInt() else null
    }

    private fun latency(e: JsonElement?): Double? {
        val p = e as? JsonPrimitive ?: return null
        if (p.isString || p is JsonNull) return null
        return p.doubleOrNull?.takeIf { it.isFinite() && it >= 0.0 }
    }
}

enum class BarKind {
    /** Results, none failed. */
    OK,

    /** At least one failed result in the bucket. */
    FAIL,

    /** No result counted in the bucket (nothing ran, or only `no_data`). */
    NONE,
}

/** One bar of a chart: [fraction] of the full height, 0..1. */
data class Bar(val atMillis: Long, val kind: BarKind, val fraction: Float, val latencyMs: Double?)

/** A window of [count] buckets that ends with the bucket holding [endMillis]. */
data class ChartWindow(val step: ResultStep, val count: Int, val endMillis: Long) {
    /** Start of the bucket that holds [endMillis] (the last, possibly partial one). */
    val lastBucket: Long get() = Math.floorDiv(endMillis, step.millis) * step.millis
    val fromMillis: Long get() = lastBucket - (count - 1) * step.millis

    /** Exclusive end for the server: just after [endMillis], so a window that ends exactly on a bucket start still holds that bucket. */
    val toMillis: Long get() = endMillis + 1000L

    fun starts(): List<Long> = List(count) { fromMillis + it * step.millis }

    companion object {
        /** D4: the last 30 minutes, one bar per minute (B2 "Ответ /health, последние 30 мин"). */
        fun sparkline(endMillis: Long) = ChartWindow(ResultStep.MINUTE, 30, endMillis)

        /** M4: the last 24 hours, one bar per hour ("Время ответа /api, 24 ч"). */
        fun day(endMillis: Long) = ChartWindow(ResultStep.HOUR, 24, endMillis)
    }
}

object ChartBars {
    /** The shortest visible bar, so a fast bucket is still seen next to a slow one. */
    const val MIN_FRACTION = 0.08f

    /** A bucket without results: a stub, not a gap that reads as "fast". */
    const val NONE_FRACTION = 0.04f

    /**
     * One bar per bucket of [window], oldest first. Height: the latency ([latencyOf]) relative to the slowest bucket of the window. A
     * failing bucket is [BarKind.FAIL]; with [failFull] (the sparkline, as B2 draws it) it is full height, otherwise it keeps its latency
     * height (full when it has none). Points outside the window are ignored.
     */
    fun bars(
        buckets: List<ResultBucket>,
        window: ChartWindow,
        latencyOf: (ResultBucket) -> Double?,
        failFull: Boolean,
    ): List<Bar> {
        val byStart = buckets.associateBy { it.atMillis }
        val inWindow = window.starts().map { byStart[it] }
        val max = inWindow.mapNotNull { b -> b?.takeIf { it.total > 0 }?.let(latencyOf) }.maxOrNull()?.takeIf { it > 0.0 }
        return window.starts().mapIndexed { i, start ->
            val b = inWindow[i]
            when {
                b == null || b.total == 0 -> Bar(start, BarKind.NONE, NONE_FRACTION, null)
                else -> {
                    val latency = latencyOf(b)
                    val scaled = if (latency != null && max != null) (latency / max).toFloat().coerceIn(MIN_FRACTION, 1f) else null
                    if (b.failed > 0) {
                        Bar(start, BarKind.FAIL, if (failFull) 1f else scaled ?: 1f, latency)
                    } else {
                        Bar(start, BarKind.OK, scaled ?: MIN_FRACTION, latency)
                    }
                }
            }
        }
    }

    /** The latency the M4 chart draws: the hour's p95, else its average. */
    fun hourLatency(b: ResultBucket): Double? = b.p95Ms ?: b.avgMs

    /** The minute step keeps no histogram: the sparkline draws the average. */
    fun minuteLatency(b: ResultBucket): Double? = b.avgMs

    /**
     * Uptime of [window] in hundredths of a percent (9993 = 99.93 %), rounded DOWN so a single failure never reads as 100 %; null when
     * the window has no counted result. Only buckets inside the window count.
     */
    fun uptimeBasisPoints(buckets: List<ResultBucket>, window: ChartWindow): Int? {
        val from = window.fromMillis
        val until = window.lastBucket
        var total = 0L
        var failed = 0L
        for (b in buckets) {
            if (b.atMillis < from || b.atMillis > until) continue
            total += b.total
            failed += minOf(b.failed, b.total)
        }
        if (total <= 0L) return null
        return (((total - failed) * 10_000L) / total).toInt()
    }

    /** `99,93 %` style: two decimals, the decimal comma in Russian, a point otherwise. */
    fun percent(basisPoints: Int, lang: String): String {
        val whole = basisPoints / 100
        val frac = basisPoints % 100
        val sep = if (lang == "ru") "," else "."
        return "$whole$sep${frac.toString().padStart(2, '0')}%"
    }
}
