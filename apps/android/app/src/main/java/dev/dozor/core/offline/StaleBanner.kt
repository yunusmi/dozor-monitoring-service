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
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.res.painterResource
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
        Icon(painterResource(R.drawable.ph_wifi_slash), contentDescription = null, tint = c.accent, modifier = Modifier.size(18.dp))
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
