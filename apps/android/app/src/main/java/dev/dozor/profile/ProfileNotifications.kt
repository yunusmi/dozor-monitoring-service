package dev.dozor.profile

import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import androidx.annotation.StringRes
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import dev.dozor.R
import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.design.Dozor
import dev.dozor.core.design.DozorButton
import dev.dozor.core.design.DozorSpacing
import dev.dozor.core.design.DozorTextButton
import dev.dozor.core.design.ErrorNotice
import dev.dozor.core.design.Kicker
import dev.dozor.shell.generalMessageRes

/** Texts of the M5 switches that depend on the data. */
object RulesText {
    /** "00–08" of the mockup: whole hours as two digits, otherwise HH:MM. */
    fun window(from: String, to: String): String {
        fun short(t: String) = if (t.endsWith(":00")) t.removeSuffix(":00") else t
        return if (from.endsWith(":00") && to.endsWith(":00")) "${short(from)}–${short(to)}" else "$from–$to"
    }
}

/**
 * M5 "Уведомления": the personal rules of the current company as switches (mapping: [NotificationSwitchMapping]). [vm] is null when
 * the person is in no company (the rules belong to a company): a note is shown instead.
 */
@Composable
fun NotificationSwitchesSection(vm: NotificationRulesViewModel?) {
    val c = Dozor.colors
    Column(verticalArrangement = Arrangement.spacedBy(DozorSpacing.s2)) {
        Kicker(stringResource(R.string.notif_title))
        if (vm == null) {
            Text(stringResource(R.string.notif_no_company), style = Dozor.type.caption, color = c.textMuted)
            return@Column
        }
        val state by vm.state.collectAsState()
        LaunchedEffect(vm) { vm.load() }
        val sw = state.switches
        if (state.notice == RulesNotice.MAYBE_SAVED) {
            Text(
                stringResource(R.string.notif_maybe_saved),
                style = Dozor.type.caption,
                color = c.textSecondary,
                modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
            )
        }
        if (sw == null) {
            if (state.error != null) {
                ErrorNotice(stringResource(R.string.notif_load_failed) + " " + stringResource((state.error ?: ApiErrorCode.UNKNOWN).generalMessageRes()))
                DozorTextButton(stringResource(R.string.company_retry), onClick = vm::load)
            } else {
                Row(Modifier.fillMaxWidth().heightIn(min = DozorSpacing.minTouch), verticalAlignment = Alignment.CenterVertically) {
                    CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp, color = c.accent)
                }
            }
            return@Column
        }
        val enabled = state.saving == null && !state.loading
        SwitchRow(R.string.notif_critical, stringResource(R.string.notif_critical_sub), sw.critical, enabled) { vm.set(NotificationSwitch.CRITICAL, it) }
        SwitchRow(R.string.notif_warning, stringResource(R.string.notif_warning_sub), sw.warning, enabled) { vm.set(NotificationSwitch.WARNING, it) }
        SwitchRow(R.string.notif_shift, stringResource(R.string.notif_shift_sub), sw.onlyOnShift, enabled) { vm.set(NotificationSwitch.ONLY_ON_SHIFT, it) }
        SwitchRow(
            title = stringResource(R.string.notif_quiet, RulesText.window(sw.quietFrom, sw.quietTo)),
            sub = stringResource(R.string.notif_quiet_sub),
            checked = sw.quietHours,
            enabled = enabled,
        ) { vm.set(NotificationSwitch.QUIET_HOURS, it) }
        val recovery = sw.recovery
        if (recovery != null) {
            SwitchRow(R.string.notif_recovery, stringResource(R.string.notif_recovery_sub), recovery, enabled) { vm.set(NotificationSwitch.RECOVERY, it) }
        }
        val hint = state.hint
        if (hint != null) {
            Text(
                stringResource(
                    when (hint) {
                        RulesHint.QUIET_NEEDS_A_RULE -> R.string.notif_hint_quiet
                        RulesHint.SHIFT_NEEDS_A_RULE -> R.string.notif_hint_shift
                        RulesHint.RULE_LIMIT -> R.string.notif_hint_limit
                    },
                ),
                style = Dozor.type.caption,
                color = c.textSecondary,
                modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
            )
        }
        val error = state.error
        if (error != null) {
            val lead = if (state.errorOfSave) R.string.notif_save_failed else R.string.notif_load_failed
            ErrorNotice(stringResource(lead) + " " + stringResource(error.generalMessageRes()))
        }
    }
}

@Composable
private fun SwitchRow(@StringRes title: Int, sub: String, checked: Boolean, enabled: Boolean, onChange: (Boolean) -> Unit) =
    SwitchRow(stringResource(title), sub, checked, enabled, onChange)

/** One row of the mockup: label and subtitle, the switch at the end, a divider; the whole row toggles (role Switch). */
@Composable
private fun SwitchRow(title: String, sub: String, checked: Boolean, enabled: Boolean, onChange: (Boolean) -> Unit) {
    val c = Dozor.colors
    Column {
        Row(
            Modifier
                .fillMaxWidth()
                .heightIn(min = 52.dp)
                .toggleable(value = checked, enabled = enabled, role = Role.Switch, onValueChange = onChange)
                .padding(vertical = DozorSpacing.s2),
            horizontalArrangement = Arrangement.spacedBy(DozorSpacing.s4),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(title, style = Dozor.type.body, color = if (enabled) c.text else c.textSecondary)
                Text(sub, style = Dozor.type.caption, color = c.textMuted)
            }
            Switch(
                checked = checked,
                onCheckedChange = null,
                enabled = enabled,
                colors = SwitchDefaults.colors(
                    checkedThumbColor = c.text,
                    checkedTrackColor = c.accent,
                    checkedBorderColor = c.accent,
                    uncheckedThumbColor = c.textMuted,
                    uncheckedTrackColor = c.fill,
                    uncheckedBorderColor = c.outline,
                ),
            )
        }
        HorizontalDivider(thickness = 1.dp, color = c.divider)
    }
}

/** M5 card "Тестовый алерт · Отправить себе": opens M8. */
@Composable
fun TestAlertCard(onOpen: () -> Unit) {
    val c = Dozor.colors
    Column(
        Modifier.fillMaxWidth().border(1.dp, c.outline, Dozor.shapes.md).padding(DozorSpacing.s6),
        verticalArrangement = Arrangement.spacedBy(DozorSpacing.s2),
    ) {
        Text(stringResource(R.string.test_alert_title), style = Dozor.type.bodyMedium, color = c.text)
        Text(stringResource(R.string.test_alert_body), style = Dozor.type.caption, color = c.textSecondary)
        DozorButton(stringResource(R.string.test_alert_send), onClick = onOpen, modifier = Modifier.padding(top = DozorSpacing.s2))
    }
}

/**
 * M5 rows "Telegram · Подключить" and "Сервер · host". The Telegram link is asked for on a tap and opened at once in Telegram (or a
 * browser); it is never shown, logged or kept. Whether Telegram is already linked is not known to the app (no endpoint says so).
 */
@Composable
fun ContactRows(vm: ProfileViewModel, state: ProfileState, serverHost: String?) {
    val c = Dozor.colors
    val context = LocalContext.current
    val link = state.telegramOpen
    LaunchedEffect(link) {
        if (link == null) return@LaunchedEffect
        val opened = try {
            context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(link.url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            true
        } catch (e: ActivityNotFoundException) {
            false
        }
        vm.telegramHandled(opened)
    }
    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Row(
            Modifier
                .fillMaxWidth()
                .heightIn(min = DozorSpacing.minTouch)
                .clickable(enabled = !state.telegramBusy, role = Role.Button, onClick = vm::connectTelegram),
            horizontalArrangement = Arrangement.spacedBy(DozorSpacing.s4),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(painterResource(R.drawable.ph_telegram_logo), contentDescription = null, tint = c.textMuted, modifier = Modifier.size(20.dp))
            Text(stringResource(R.string.profile_telegram), style = Dozor.type.body, color = c.text, modifier = Modifier.weight(1f))
            if (state.telegramBusy) {
                CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp, color = c.accent)
            } else {
                Text(stringResource(R.string.profile_telegram_connect), style = Dozor.type.caption, color = c.link)
            }
        }
        Text(stringResource(R.string.profile_telegram_hint), style = Dozor.type.caption, color = c.textMuted)
        val error = state.telegramError
        if (error != null) {
            ErrorNotice(
                stringResource(if (error == ApiErrorCode.UNAVAILABLE) R.string.profile_telegram_unavailable else error.generalMessageRes()),
                Modifier.padding(top = DozorSpacing.s2),
            )
        }
        if (state.telegramNoApp) ErrorNotice(stringResource(R.string.profile_telegram_no_app), Modifier.padding(top = DozorSpacing.s2))
        if (serverHost != null) {
            Row(
                Modifier.fillMaxWidth().heightIn(min = DozorSpacing.minTouch),
                horizontalArrangement = Arrangement.spacedBy(DozorSpacing.s4),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(painterResource(R.drawable.ph_hard_drives), contentDescription = null, tint = c.textMuted, modifier = Modifier.size(20.dp))
                Text(stringResource(R.string.profile_server), style = Dozor.type.body, color = c.text, modifier = Modifier.weight(1f))
                Text(serverHost, style = Dozor.type.caption, color = c.textMuted, maxLines = 1)
            }
        }
    }
}
