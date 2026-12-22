package dev.dozor.core.offline

import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.ButtonDefaults
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.path
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.dozor.R
import dev.dozor.core.design.Dozor
import dev.dozor.core.design.DozorSpacing
import java.time.ZoneId

/**
 * The banner of X8 "телефон без сети": wifi-slash, "Нет связи · данные на 09:32", "Повторить". It sits above a list whose data is not
 * fresh ([StaleKind]); the time is the time of the data shown, in the phone's zone.
 */
@Composable
fun StaleBanner(kind: StaleKind, atMillis: Long, clock: () -> Long, onRetry: () -> Unit, modifier: Modifier = Modifier) {
    val c = Dozor.colors
    val locale = LocalConfiguration.current.locales[0]
    val at = OfflineTime.label(atMillis, clock(), ZoneId.systemDefault(), locale)
    val text = stringResource(
        when (kind) {
            StaleKind.NO_CONNECTION -> R.string.offline_banner_no_connection
            StaleKind.REFRESH_FAILED -> R.string.offline_banner_failed
            StaleKind.CACHED -> R.string.offline_banner_cached
        },
        at,
    )
    Row(
        modifier
            .fillMaxWidth()
            .heightIn(min = DozorSpacing.minTouch)
            .border(1.dp, c.accent, Dozor.shapes.md)
            .padding(start = DozorSpacing.s4)
            .semantics { liveRegion = LiveRegionMode.Polite },
        horizontalArrangement = Arrangement.spacedBy(DozorSpacing.s3),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(WifiSlash, contentDescription = null, tint = c.accent, modifier = Modifier.size(18.dp))
        Text(text, style = Dozor.type.caption.copy(fontSize = 13.sp), color = c.text, modifier = Modifier.weight(1f).padding(vertical = DozorSpacing.s3))
        // While the first refresh is on its way there is nothing to retry yet.
        if (kind != StaleKind.CACHED) {
            TextButton(
                onClick = onRetry,
                modifier = Modifier.heightIn(min = DozorSpacing.minTouch),
                colors = ButtonDefaults.textButtonColors(contentColor = c.link),
            ) { Text(stringResource(R.string.incidents_retry), style = Dozor.type.caption.copy(fontSize = 13.sp)) }
        }
    }
}

/**
 * Phosphor "wifi-slash" (regular), drawn as strokes on the 256 grid like the other hand-made icons of the app (the arcs are not
 * broken at the slash as in the original). The drawable folder belongs to another task, so the icon lives in code.
 */
private val WifiSlash: ImageVector by lazy {
    val stroke = SolidColor(Color.Black)
    ImageVector.Builder("ph_wifi_slash", 24.dp, 24.dp, 256f, 256f).apply {
        path(stroke = stroke, strokeLineWidth = 16f, strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round) {
            moveTo(48f, 40f)
            lineTo(208f, 216f)
        }
        path(stroke = stroke, strokeLineWidth = 16f, strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round) {
            moveTo(25f, 98f)
            arcTo(150f, 150f, 0f, false, true, 231f, 98f)
        }
        path(stroke = stroke, strokeLineWidth = 16f, strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round) {
            moveTo(59f, 132f)
            arcTo(100f, 100f, 0f, false, true, 197f, 132f)
        }
        path(stroke = stroke, strokeLineWidth = 16f, strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round) {
            moveTo(93f, 164f)
            arcTo(50f, 50f, 0f, false, true, 163f, 164f)
        }
        path(fill = SolidColor(Color.Black)) {
            moveTo(116f, 200f)
            arcTo(12f, 12f, 0f, true, true, 140f, 200f)
            arcTo(12f, 12f, 0f, true, true, 116f, 200f)
            close()
        }
    }.build()
}
