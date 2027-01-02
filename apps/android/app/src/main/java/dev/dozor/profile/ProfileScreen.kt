package dev.dozor.profile

import android.content.ActivityNotFoundException
import android.content.Intent
import android.provider.Settings
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import dev.dozor.R
import dev.dozor.alerts.CriticalAlertsSetupCard
import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.company.Company
import dev.dozor.core.design.Dozor
import dev.dozor.core.design.DozorButton
import dev.dozor.core.design.DozorSpacing
import dev.dozor.core.design.DozorTextButton
import dev.dozor.core.design.DozorTextField
import dev.dozor.core.design.ErrorNotice
import dev.dozor.core.design.Kicker
import dev.dozor.shell.CompanyPickerDialog
import dev.dozor.shell.companyLine
import dev.dozor.shell.generalMessageRes

private const val MAX_ZONES_SHOWN = 80

/** M5: who I am, the three editable fields (Q-62), notifications, two-factor, sign-out. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ProfileScreen(
    vm: ProfileViewModel,
    /** The company of the session (M5: "CompanyApp · Инженер" under the name); null: the person is in none. */
    company: Company?,
    companies: List<Company>,
    onPickCompany: (String) -> Unit,
    onOpenMfaSetup: () -> Unit,
    onSignOut: () -> Unit,
    /** M5 switches of the current company; null without a company. */
    rulesVm: NotificationRulesViewModel? = null,
    /** M5 "Сервер": the host this session talks to; null hides the row. */
    serverHost: String? = null,
    /** M5 "Тестовый алерт · Отправить себе": opens M8. */
    onOpenTestAlert: (() -> Unit)? = {},
) {
    val c = Dozor.colors
    val state by vm.state.collectAsState()
    LaunchedEffect(Unit) { vm.load() }
    var confirmSignOut by rememberSaveable { mutableStateOf(false) }
    var pickZone by rememberSaveable { mutableStateOf(false) }
    var pickCompany by rememberSaveable { mutableStateOf(false) }

    Column(
        Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(top = DozorSpacing.s4, bottom = DozorSpacing.s8),
        verticalArrangement = Arrangement.spacedBy(DozorSpacing.s6),
    ) {
        Header(state.me, company)
        if (company != null && companies.size > 1) CompanyRow(company, onChange = { pickCompany = true })

        // M5 in the mockup's order: switches, test alert, Telegram and server.
        NotificationSwitchesSection(rulesVm)
        if (onOpenTestAlert != null) TestAlertCard(onOpenTestAlert)
        else Text(stringResource(R.string.server_push_unavailable), style = Dozor.type.caption, color = c.textSecondary)
        ContactRows(vm, state, serverHost)

        Column(
            Modifier.fillMaxWidth().border(1.dp, c.outline, Dozor.shapes.md).padding(DozorSpacing.s6),
            verticalArrangement = Arrangement.spacedBy(DozorSpacing.s4),
        ) {
            DozorTextField(
                value = state.nameDraft,
                onValueChange = vm::setName,
                label = stringResource(R.string.profile_name),
                error = state.nameIssue?.let { stringResource(it.messageRes()) },
                enabled = !state.saving,
            )
            Column(verticalArrangement = Arrangement.spacedBy(DozorSpacing.s2)) {
                Text(stringResource(R.string.profile_language), style = Dozor.type.caption, color = c.textSecondary)
                Row(Modifier.fillMaxWidth().selectableGroup(), horizontalArrangement = Arrangement.spacedBy(DozorSpacing.s3)) {
                    LanguagePill("ru", R.string.profile_language_ru, state.localeDraft == "ru", !state.saving, vm::setLocale)
                    LanguagePill("en", R.string.profile_language_en, state.localeDraft == "en", !state.saving, vm::setLocale)
                }
                Text(stringResource(R.string.profile_language_hint), style = Dozor.type.caption, color = c.textMuted)
            }
            Column(verticalArrangement = Arrangement.spacedBy(DozorSpacing.s2)) {
                Text(stringResource(R.string.profile_timezone), style = Dozor.type.caption, color = c.textSecondary)
                Row(
                    Modifier
                        .fillMaxWidth()
                        .heightIn(min = DozorSpacing.minTouch)
                        .border(1.dp, c.outline, Dozor.shapes.md)
                        .clickable(enabled = !state.saving, role = Role.Button) { pickZone = true }
                        .padding(horizontal = DozorSpacing.s6),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(state.timezoneDraft, style = Dozor.type.body, color = c.text, modifier = Modifier.weight(1f))
                    Text(stringResource(R.string.profile_timezone_change), style = Dozor.type.caption, color = c.link)
                }
            }
            if (state.error != null) ErrorNotice(stringResource((state.error ?: ApiErrorCode.UNKNOWN).generalMessageRes()))
            if (state.saved) {
                Text(
                    stringResource(R.string.profile_saved),
                    style = Dozor.type.caption,
                    color = c.textSecondary,
                    modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                )
            }
            DozorButton(
                stringResource(R.string.profile_save),
                onClick = vm::save,
                enabled = state.dirty && !state.saving,
                busy = state.saving,
            )
        }

        Column(verticalArrangement = Arrangement.spacedBy(DozorSpacing.s1)) {
            Kicker(stringResource(R.string.profile_security))
            val mfa = state.me.mfaEnabled
            if (mfa != null) {
                Text(
                    stringResource(if (mfa) R.string.profile_mfa_on else R.string.profile_mfa_off),
                    style = Dozor.type.caption,
                    color = c.textMuted,
                )
            }
        }
        DozorButton(stringResource(R.string.profile_mfa_setup), onClick = onOpenMfaSetup)
        CriticalAlertsSetupCard()
        NotificationSettingsButton()
        DozorTextButton(stringResource(R.string.profile_signout), onClick = { confirmSignOut = true })
    }

    if (pickCompany) {
        CompanyPickerDialog(
            companies = companies,
            currentId = company?.id,
            onPick = {
                pickCompany = false
                if (it != company?.id) onPickCompany(it)
            },
            onDismiss = { pickCompany = false },
        )
    }

    if (pickZone) {
        ZoneDialog(
            current = state.timezoneDraft,
            onPick = {
                vm.setTimezone(it)
                pickZone = false
            },
            onDismiss = { pickZone = false },
        )
    }

    if (confirmSignOut) {
        ModalBottomSheet(
            onDismissRequest = { confirmSignOut = false },
            containerColor = c.surface,
            contentColor = c.text,
            shape = Dozor.shapes.lg,
        ) {
            Column(
                Modifier.fillMaxWidth().padding(horizontal = DozorSpacing.s8, vertical = DozorSpacing.s6),
                verticalArrangement = Arrangement.spacedBy(DozorSpacing.s4),
            ) {
                Text(stringResource(R.string.signout_title), style = Dozor.type.section, color = c.text)
                Text(stringResource(R.string.signout_body), style = Dozor.type.body, color = c.textSecondary)
                DozorButton(stringResource(R.string.signout_confirm), onClick = {
                    confirmSignOut = false
                    onSignOut()
                })
                DozorTextButton(stringResource(R.string.cancel), onClick = { confirmSignOut = false })
            }
        }
    }
}

private fun ProfileValidation.Issue.messageRes(): Int = when (this) {
    ProfileValidation.Issue.NAME_EMPTY -> R.string.profile_name_empty
    ProfileValidation.Issue.NAME_TOO_LONG -> R.string.profile_name_long
    ProfileValidation.Issue.NAME_CHARS -> R.string.profile_name_chars
    ProfileValidation.Issue.LOCALE, ProfileValidation.Issue.TIMEZONE -> R.string.error_validation
}

/** Two letters of the name (or the email) in a round avatar, then the name, "company · role" (M5) and the email. */
@Composable
private fun Header(me: ProfileMe, company: Company?) {
    val c = Dozor.colors
    Row(horizontalArrangement = Arrangement.spacedBy(DozorSpacing.s6), verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.size(52.dp).clip(CircleShape).background(c.navPill), contentAlignment = Alignment.Center) {
            Text(initials(me.name ?: me.email), style = Dozor.type.bodyMedium, color = c.onProblem)
        }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Kicker(stringResource(R.string.profile_signed_in_as))
            Text(me.name ?: me.email, style = Dozor.type.section, color = c.text, maxLines = 1)
            if (company != null) Text(companyLine(company), style = Dozor.type.caption, color = c.textSecondary, maxLines = 2)
            if (me.name != null) Text(me.email, style = Dozor.type.caption, color = c.textMuted, maxLines = 1)
        }
    }
}

/** The switcher, only for a person in several companies. */
@Composable
private fun CompanyRow(company: Company, onChange: () -> Unit) {
    val c = Dozor.colors
    Column(verticalArrangement = Arrangement.spacedBy(DozorSpacing.s2)) {
        Text(stringResource(R.string.company_title), style = Dozor.type.caption, color = c.textSecondary)
        Row(
            Modifier
                .fillMaxWidth()
                .heightIn(min = DozorSpacing.minTouch)
                .border(1.dp, c.outline, Dozor.shapes.md)
                .clickable(role = Role.Button, onClick = onChange)
                .padding(horizontal = DozorSpacing.s6),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(company.label, style = Dozor.type.body, color = c.text, modifier = Modifier.weight(1f), maxLines = 1)
            Text(stringResource(R.string.company_change), style = Dozor.type.caption, color = c.link)
        }
    }
}

internal fun initials(source: String): String {
    val parts = source.trim().split(' ', '@', '.', '_', '-').filter { it.isNotEmpty() }
    val letters = parts.take(2).mapNotNull { p -> p.firstOrNull { it.isLetterOrDigit() } }
    return if (letters.isEmpty()) "?" else letters.joinToString("").uppercase()
}

@Composable
private fun LanguagePill(code: String, labelRes: Int, selected: Boolean, enabled: Boolean, onSelect: (String) -> Unit) {
    val c = Dozor.colors
    Box(
        Modifier
            .heightIn(min = DozorSpacing.minTouch)
            .clip(Dozor.shapes.md)
            .background(if (selected) c.navPill else Color.Transparent)
            .border(1.dp, if (selected) c.accent else c.outline, Dozor.shapes.md)
            .selectable(selected = selected, enabled = enabled, onClick = { onSelect(code) }, role = Role.RadioButton)
            .padding(horizontal = DozorSpacing.s8),
        contentAlignment = Alignment.Center,
    ) {
        Text(stringResource(labelRes), style = Dozor.type.bodyMedium, color = if (selected) c.onProblem else c.textSecondary)
    }
}

/** D5 lives in the system settings (channels of this app): one tap opens them. */
@Composable
private fun NotificationSettingsButton() {
    val context = LocalContext.current
    DozorButton(stringResource(R.string.profile_notifications), onClick = {
        val intent = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
            .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        try {
            context.startActivity(intent)
        } catch (e: ActivityNotFoundException) {
            // a device without the settings screen: nothing to open
        }
    })
}

@Composable
private fun ZoneDialog(current: String, onPick: (String) -> Unit, onDismiss: () -> Unit) {
    val c = Dozor.colors
    var query by rememberSaveable { mutableStateOf("") }
    val shown = remember(query) { TimeZones.search(query).take(MAX_ZONES_SHOWN) }
    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = c.surface,
        titleContentColor = c.text,
        textContentColor = c.textSecondary,
        title = { Text(stringResource(R.string.profile_timezone), style = Dozor.type.section) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(DozorSpacing.s3)) {
                DozorTextField(value = query, onValueChange = { query = it.take(64) }, label = stringResource(R.string.profile_timezone_search))
                LazyColumn(Modifier.fillMaxWidth().heightIn(max = 300.dp)) {
                    items(shown, key = { it }) { zone ->
                        Text(
                            zone,
                            style = if (zone == current) Dozor.type.bodyMedium else Dozor.type.body,
                            color = if (zone == current) c.onProblem else c.text,
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(min = DozorSpacing.minTouch)
                                .clickable(role = Role.Button) { onPick(zone) }
                                .padding(vertical = DozorSpacing.s3),
                        )
                    }
                }
            }
        },
        confirmButton = { DozorTextButton(stringResource(R.string.cancel), onClick = onDismiss) },
    )
}
