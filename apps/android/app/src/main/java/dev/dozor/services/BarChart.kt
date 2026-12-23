package dev.dozor.services

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import dev.dozor.core.design.Dozor

/**
 * The bars of the mockups (B2 sparkline, M4 "24 ч"): equal columns with a 3dp gap and 2dp corners, bottom-aligned. Healthy buckets in
 * the neutral bar colour, failing ones in the accent, empty ones as a short outline-coloured stub. Drawn with Compose Canvas, no
 * chart library. [description] is what a screen reader says for the whole chart (the bars themselves are not focusable).
 */
@Composable
fun BarChart(bars: List<Bar>, height: Dp, description: String, modifier: Modifier = Modifier) {
    val c = Dozor.colors
    val ok = c.healthy
    val fail = c.accent
    val none = c.outline
    Canvas(
        modifier
            .fillMaxWidth()
            .height(height)
            .semantics { contentDescription = description },
    ) {
        if (bars.isEmpty()) return@Canvas
        val gap = 3.dp.toPx()
        val radius = 2.dp.toPx()
        val n = bars.size
        val width = ((size.width - gap * (n - 1)) / n).coerceAtLeast(1f)
        bars.forEachIndexed { i, bar ->
            val h = (size.height * bar.fraction.coerceIn(0f, 1f)).coerceAtLeast(2f)
            val x = i * (width + gap)
            drawRoundRect(
                color = when (bar.kind) {
                    BarKind.OK -> ok
                    BarKind.FAIL -> fail
                    BarKind.NONE -> none
                },
                topLeft = Offset(x, size.height - h),
                size = Size(width, h),
                cornerRadius = CornerRadius(radius, radius),
            )
        }
    }
}
