package dev.dozor.incidents

import androidx.annotation.StringRes
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.dozor.R
import dev.dozor.core.design.Dozor
import dev.dozor.core.design.DozorSpacing
import dev.dozor.services.BarChart
import dev.dozor.services.BarKind
import dev.dozor.services.ChartBars

/** T-398: the label of a status-page state (the web wording, `features/incidents/messages.ts`). */
@StringRes
fun StatusPageState.labelRes(): Int = when (this) {
    StatusPageState.INVESTIGATING -> R.string.status_state_investigating
    StatusPageState.IDENTIFIED -> R.string.status_state_identified
    StatusPageState.MONITORING -> R.string.status_state_monitoring
    StatusPageState.RESOLVED -> R.string.status_state_resolved
}

/**
 * B2 "Ответ /health, последние 30 мин": one bar per minute of the root check (average latency; a minute with a failure full height in
 * the accent; a minute without results a stub). Not shown for a manual incident, without data, or before the first answer.
 */
@Composable
internal fun SparklineCard(spark: SparkState, resolved: Boolean) {
    val c = Dozor.colors
    val bars = ChartBars.bars(spark.buckets, spark.window, ChartBars::minuteLatency, failFull = true)
    if (bars.all { it.kind == BarKind.NONE }) return
    val failing = bars.count { it.kind == BarKind.FAIL }
    Column(
        Modifier.fillMaxWidth().background(c.surface, Dozor.shapes.md).padding(DozorSpacing.s4),
        verticalArrangement = Arrangement.spacedBy(DozorSpacing.s3),
    ) {
        Text(
            stringResource(if (resolved) R.string.spark_resolved else R.string.spark_open),
            style = Dozor.type.caption.copy(fontSize = 11.sp),
            color = c.textMuted,
        )
        val minutes = pluralStringResource(R.plurals.spark_minutes, bars.size, bars.size)
        BarChart(bars, 56.dp, stringResource(R.string.spark_description, minutes, failing))
    }
}
