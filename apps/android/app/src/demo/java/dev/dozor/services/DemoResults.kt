package dev.dozor.services

/**
 * T-398 demo data for the charts (M4 24 h, D4 sparkline): aggregated points as `GET /checks/{id}/results?step=` serves them, oldest
 * first. Deterministic: the latency of a bucket is derived from the check id and the bucket start, so a redraw shows the same bars.
 */
object DemoResults {
    /**
     * One point per bucket of [window]. [baseMs]: the usual latency (null: a heartbeat, no latency). Buckets that start at or after
     * [failingSince] failed completely; otherwise about one bucket in 40 has a single failed result. [gaps]: every bucket whose index is
     * a multiple of it has no result (null: none).
     */
    fun buckets(checkId: String, window: ChartWindow, baseMs: Int?, failingSince: Long? = null, gaps: Int? = null): List<ResultBucket> {
        val perBucket = if (window.step == ResultStep.MINUTE) 2 else 120
        return window.starts().mapIndexedNotNull { i, start ->
            if (gaps != null && gaps > 0 && i % gaps == 0 && i > 0) return@mapIndexedNotNull null
            val h = mix(checkId.hashCode().toLong() * 31 + start / window.step.millis)
            val failing = failingSince != null && start + window.step.millis > failingSince
            val failed = when {
                failing -> perBucket
                Math.floorMod(h, 40L) == 0L -> 1
                else -> 0
            }
            val avg = baseMs?.let { it * (0.7 + Math.floorMod(h, 60L) / 100.0) }
            ResultBucket(start, perBucket, failed, avg, if (window.step == ResultStep.MINUTE) null else avg?.let { it * 1.6 })
        }
    }

    private fun mix(x: Long): Long {
        var z = x + -0x61c8864680b583ebL
        z = (z xor (z ushr 30)) * -0x40a7b892e31b1a47L
        z = (z xor (z ushr 27)) * -0x6b2fb644ecceee15L
        return z xor (z ushr 31)
    }
}
