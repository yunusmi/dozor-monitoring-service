package dev.dozor.incidents

import androidx.annotation.DrawableRes
import androidx.annotation.StringRes
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import dev.dozor.R
import dev.dozor.auth.messageRes
import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.design.Dozor
import dev.dozor.core.design.DozorSpacing
import dev.dozor.core.design.DozorTextButton
import dev.dozor.incidents.queue.QueueRejection
import dev.dozor.incidents.queue.RejectReason
import kotlinx.coroutines.delay
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

/** Localized text of an error on the incident screens: the auth messages plus the three an action can meet. */
@StringRes
fun ApiErrorCode.incidentMessageRes(): Int = when (this) {
    ApiErrorCode.FORBIDDEN, ApiErrorCode.INSUFFICIENT_SCOPE, ApiErrorCode.ENV_SCOPE_DENIED -> R.string.error_forbidden
    ApiErrorCode.NOT_FOUND -> R.string.error_not_found
    ApiErrorCode.CONFLICT, ApiErrorCode.INVALID_STATE -> R.string.error_conflict
    else -> messageRes()
}

@StringRes
fun IncidentAction.labelRes(): Int = when (this) {
    IncidentAction.ACK -> R.string.kind_ack
    IncidentAction.ESCALATE -> R.string.kind_escalate
    IncidentAction.SNOOZE -> R.string.kind_snooze
    IncidentAction.NOTE -> R.string.kind_note
    IncidentAction.RESOLVE -> R.string.kind_resolve
}

@StringRes
fun TimelineKind.labelRes(): Int = when (this) {
    TimelineKind.OPENED -> R.string.timeline_opened
    TimelineKind.NOTIFIED -> R.string.timeline_notified
    TimelineKind.ACKED -> R.string.timeline_acked
    TimelineKind.ESCALATED -> R.string.timeline_escalated
    TimelineKind.NOTE -> R.string.timeline_note
    TimelineKind.STATUS_PAGE -> R.string.timeline_status_page
    TimelineKind.RESOLVED -> R.string.timeline_resolved
    TimelineKind.GROUPED -> R.string.timeline_grouped
    TimelineKind.OTHER -> R.string.timeline_other
}

@DrawableRes
fun Incident.iconRes(): Int = when {
    status == IncidentStatus.RESOLVED -> R.drawable.ph_check
    severity == Severity.CRITICAL -> R.drawable.ph_siren
    else -> R.drawable.ph_warning
}

@Composable
fun Age.text(): String = when (unit) {
    AgeUnit.NOW -> stringResource(R.string.age_now)
    AgeUnit.MINUTES -> stringResource(R.string.age_minutes, value.toInt())
    AgeUnit.HOURS -> stringResource(R.string.age_hours, value.toInt())
    AgeUnit.DAYS -> stringResource(R.string.age_days, value.toInt())
}

/** `HH:mm` in the device time zone. */
fun clockText(millis: Long?): String {
    if (millis == null) return ""
    return DateTimeFormatter.ofPattern("HH:mm", Locale.ROOT).format(Instant.ofEpochMilli(millis).atZone(ZoneId.systemDefault()))
}

/** "Now" that moves every [periodMillis]; the clock is injectable so previews and tests control time. */
@Composable
fun rememberNow(clock: () -> Long, periodMillis: Long = 30_000): Long {
    var now by remember { mutableLongStateOf(clock()) }
    LaunchedEffect(clock, periodMillis) {
        while (true) {
            delay(periodMillis)
            now = clock()
        }
    }
    return now
}

/** Shown once for actions the queue gave up on. Closing it consumes exactly the shown ones. */
@Composable
fun RejectionsDialog(items: List<QueueRejection>, onDismiss: () -> Unit) {
    val c = Dozor.colors
    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = c.surface,
        titleContentColor = c.text,
        textContentColor = c.textSecondary,
        title = { Text(stringResource(R.string.rejected_title), style = Dozor.type.section) },
        text = {
            Column(
                Modifier.fillMaxWidth().heightIn(max = 360.dp).verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(DozorSpacing.s4),
            ) {
                items.forEach { r ->
                    val reason = when (r.reason) {
                        RejectReason.SERVER_REFUSED -> stringResource((r.code ?: ApiErrorCode.UNKNOWN).incidentMessageRes())
                        RejectReason.TOO_MANY_ATTEMPTS -> stringResource(R.string.rejected_reason_attempts)
                        RejectReason.EXPIRED -> stringResource(R.string.rejected_reason_expired)
                        RejectReason.INVALID -> stringResource(R.string.rejected_reason_invalid)
                        RejectReason.NO_ESCALATION -> stringResource(R.string.rejected_reason_no_escalation)
                    }
                    Column(verticalArrangement = Arrangement.spacedBy(DozorSpacing.s1)) {
                        Text(
                            stringResource(R.string.rejected_item, r.kind?.let { stringResource(it.labelRes()) } ?: stringResource(R.string.kind_unknown), reason),
                            style = Dozor.type.body,
                            color = c.text,
                        )
                        if (!r.noteText.isNullOrEmpty()) {
                            Text(stringResource(R.string.rejected_note_copy), style = Dozor.type.caption, color = c.textMuted)
                            SelectionContainer {
                                Text(r.noteText, style = Dozor.type.body, color = c.text, modifier = Modifier.padding(top = DozorSpacing.s1))
                            }
                        }
                    }
                }
            }
        },
        confirmButton = { DozorTextButton(stringResource(R.string.rejected_ok), onClick = onDismiss) },
    )
}
