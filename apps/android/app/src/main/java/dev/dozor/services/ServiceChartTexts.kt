package dev.dozor.services

/**
 * T-398 texts of the M4 chart. They live here, not in `res/values*`, because the string resources belong to another task; Russian is
 * the default and English is used when the app's `lang_code` resource says "en" (the same choice Android makes for `values-en`).
 * Move them into the string files when convenient (same keys, see the report of T-398).
 */
data class ServiceChartTexts(
    /** "Время ответа %1$s, 24 ч": %1$s is the check target ("GET /api"). */
    val title: String,
    val p95: String,
    val p95None: String,
    val uptime: String,
    val uptimeNone: String,
    val noData: String,
    val failed: String,
    val hint: String,
    /** Screen reader: "%1$s bars, %2$s failing hours". */
    val description: String,
) {
    companion object {
        val RU = ServiceChartTexts(
            title = "Время ответа %1\$s, 24 ч",
            p95 = "p95 %1\$d мс",
            p95None = "p95 нет данных",
            uptime = "аптайм %1\$s",
            uptimeNone = "аптайм нет данных",
            noData = "За 24 часа нет результатов этой проверки",
            failed = "Не удалось загрузить график",
            hint = "Нажмите на проверку, чтобы показать её график",
            description = "График за 24 часа: %1\$d часов, со сбоями %2\$d",
        )
        val EN = ServiceChartTexts(
            title = "Response time %1\$s, 24 h",
            p95 = "p95 %1\$d ms",
            p95None = "p95 no data",
            uptime = "uptime %1\$s",
            uptimeNone = "uptime no data",
            noData = "No results of this check in the last 24 hours",
            failed = "Could not load the chart",
            hint = "Tap a check to show its chart",
            description = "24-hour chart: %1\$d hours, %2\$d with failures",
        )

        fun of(lang: String): ServiceChartTexts = if (lang == "en") EN else RU
    }
}
