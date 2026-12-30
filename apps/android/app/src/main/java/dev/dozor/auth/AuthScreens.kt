package dev.dozor.auth

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.border
import androidx.compose.foundation.background
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.runtime.collectAsState
import dev.dozor.R
import dev.dozor.core.api.ApiConfig
import dev.dozor.core.api.Region
import dev.dozor.core.design.Dozor
import dev.dozor.core.design.DozorButton
import dev.dozor.core.design.DozorSpacing
import dev.dozor.core.design.DozorTextButton
import dev.dozor.core.design.DozorTextField
import dev.dozor.core.design.ErrorNotice
import dev.dozor.core.design.Kicker
import dev.dozor.core.design.contentWidth

/** What the shell tells the signed-out flow about the build. */
class AuthFlowConfig(
    val server: ApiConfig,
    val onServer: ((ApiConfig) -> Boolean)?,
    /** Release builds let the user pick the data region; debug talks to the one local backend. */
    val showRegionPicker: Boolean,
    val region: Region,
    val onRegionChange: (Region) -> Unit,
)

@Composable
fun SignedOutFlow(vm: AuthViewModel, config: AuthFlowConfig) {
    val state by vm.state.collectAsState()
    var email by rememberSaveable { mutableStateOf("") }
    BackHandler(enabled = state.step != AuthStep.SignIn) { vm.back() }

    AuthScaffold {
        when (val step = state.step) {
            AuthStep.SignIn -> SignInScreen(state, config, email, { email = it }, vm)
            AuthStep.SignUp -> SignUpScreen(state, email, { email = it }, vm)
            is AuthStep.VerifyEmail -> CodeScreen(
                kicker = stringResource(R.string.verify_kicker),
                title = stringResource(R.string.verify_title),
                lead = stringResource(R.string.verify_lead, step.email),
                label = stringResource(R.string.verify_code_label),
                button = stringResource(R.string.verify_button),
                state = state,
                onSubmit = vm::verifyEmail,
                onCancel = { vm.goTo(AuthStep.SignIn) },
            )
            is AuthStep.Mfa -> MfaScreen(state, vm)
            is AuthStep.PairConfirm -> PairConfirmScreen(step, state, config, vm)
        }
    }
}

@Composable
private fun AuthScaffold(content: @Composable () -> Unit) {
    Box(
        Modifier
            .fillMaxSize()
            .background(Dozor.colors.bg)
            .safeDrawingPadding()
            .imePadding()
            .verticalScroll(rememberScrollState()),
        contentAlignment = Alignment.TopCenter,
    ) {
        Column(
            Modifier.contentWidth().fillMaxWidth().padding(horizontal = DozorSpacing.s8, vertical = DozorSpacing.s8),
            verticalArrangement = Arrangement.spacedBy(DozorSpacing.s6),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(DozorSpacing.s2)) {
                // The "Signal D" mark (T-486); decorative, the app name next to it is the label.
                Image(
                    painterResource(if (Dozor.colors.isDark) R.drawable.dozor_mark_on_dark else R.drawable.dozor_mark_on_light),
                    contentDescription = null,
                    modifier = Modifier.size(40.dp),
                )
                Text(stringResource(R.string.app_name), style = Dozor.type.section, color = Dozor.colors.text)
            }
            content()
        }
    }
}

@Composable
private fun Heading(kicker: String, title: String, lead: String? = null) {
    Column(verticalArrangement = Arrangement.spacedBy(DozorSpacing.s2)) {
        Kicker(kicker)
        Text(title, style = Dozor.type.title, color = Dozor.colors.text)
        if (lead != null) Text(lead, style = Dozor.type.body, color = Dozor.colors.textSecondary)
    }
}

@Composable
private fun issueText(state: AuthUiState, field: Field): String? =
    state.issues[field]?.let { stringResource(it.messageRes(field)) }

@Composable
private fun SignInScreen(
    state: AuthUiState,
    config: AuthFlowConfig,
    email: String,
    onEmail: (String) -> Unit,
    vm: AuthViewModel,
) {
    var password by remember { mutableStateOf("") }
    Heading(stringResource(R.string.signin_kicker), stringResource(R.string.signin_title))
    config.onServer?.let { ServerPicker(config.server, !state.busy, it) }
    DemoHint() // flavor-specific: empty in live
    if (config.showRegionPicker) RegionPicker(config.region, config.onRegionChange, enabled = !state.busy)
    state.error?.let { ErrorNotice(stringResource(it.messageRes())) }
    DozorTextField(
        value = email, onValueChange = onEmail, label = stringResource(R.string.email_label),
        error = issueText(state, Field.EMAIL), keyboardType = KeyboardType.Email, enabled = !state.busy,
    )
    DozorTextField(
        value = password, onValueChange = { password = it }, label = stringResource(R.string.password_label),
        error = issueText(state, Field.PASSWORD), secret = true, enabled = !state.busy,
        imeAction = ImeAction.Done, onImeAction = { vm.signIn(email, password) },
    )
    DozorButton(stringResource(R.string.signin_button), onClick = { vm.signIn(email, password) }, busy = state.busy)
    PairingEntry(state, vm) // T-403: "или · Сканировать QR из веб-панели"
    Row(verticalAlignment = Alignment.CenterVertically) {
        Text(stringResource(R.string.signin_no_account), style = Dozor.type.body, color = Dozor.colors.textSecondary)
        DozorTextButton(stringResource(R.string.signin_to_signup), onClick = { vm.goTo(AuthStep.SignUp) }, enabled = !state.busy)
    }
}

@Composable
private fun ServerPicker(current: ApiConfig, enabled: Boolean, change: (ApiConfig) -> Boolean) {
    var open by rememberSaveable { mutableStateOf(false) }
    DozorTextButton(stringResource(R.string.server_change, current.origin), onClick = { open = true }, enabled = enabled)
    if (!open) return
    var value by remember { mutableStateOf(if (current.isCustom) current.origin else "https://") }
    var error by remember { mutableStateOf<Int?>(null) }
    val candidate = remember(value) { runCatching { ApiConfig.https(value) }.getOrNull() }
    AlertDialog(
        onDismissRequest = { open = false },
        title = { Text(stringResource(R.string.server_title)) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(DozorSpacing.s2)) {
                Text(stringResource(R.string.server_hint))
                DozorTextField(
                    value = value, onValueChange = { value = it; error = null },
                    label = stringResource(R.string.server_address), keyboardType = KeyboardType.Uri,
                    error = error?.let { stringResource(it) },
                )
                DozorTextButton(stringResource(R.string.server_default), onClick = {
                    value = ApiConfig.forRegion(Region.RU).origin
                    error = null
                })
                if (candidate != null) {
                    Text(candidate.origin, style = Dozor.type.bodyMedium)
                    if (candidate.isCustom) Text(stringResource(R.string.server_warning), style = Dozor.type.caption)
                }
            }
        },
        confirmButton = {
            DozorTextButton(stringResource(R.string.server_use), enabled = enabled, onClick = {
                when {
                    candidate == null -> error = R.string.server_invalid
                    candidate.origin == current.origin || change(candidate) -> open = false
                    else -> error = R.string.server_failed
                }
            })
        },
        dismissButton = { DozorTextButton(stringResource(R.string.cancel), onClick = { open = false }) },
    )
}

@Composable
private fun SignUpScreen(state: AuthUiState, email: String, onEmail: (String) -> Unit, vm: AuthViewModel) {
    var password by remember { mutableStateOf("") }
    Heading(stringResource(R.string.signup_kicker), stringResource(R.string.signup_title), stringResource(R.string.signup_lead))
    state.error?.let { ErrorNotice(stringResource(it.messageRes())) }
    DozorTextField(
        value = email, onValueChange = onEmail, label = stringResource(R.string.email_label),
        error = issueText(state, Field.EMAIL), keyboardType = KeyboardType.Email, enabled = !state.busy,
    )
    DozorTextField(
        value = password, onValueChange = { password = it }, label = stringResource(R.string.password_new_label),
        error = issueText(state, Field.PASSWORD), secret = true, enabled = !state.busy,
        imeAction = ImeAction.Done, onImeAction = { vm.signUp(email, password) },
    )
    Text(stringResource(R.string.password_rule), style = Dozor.type.caption, color = Dozor.colors.textMuted)
    DozorButton(stringResource(R.string.signup_button), onClick = { vm.signUp(email, password) }, busy = state.busy)
    DozorTextButton(stringResource(R.string.signup_to_signin), onClick = { vm.goTo(AuthStep.SignIn) }, enabled = !state.busy)
}

/** One 6-digit code field with a submit and a way out. Used by the email confirmation. */
@Composable
private fun CodeScreen(
    kicker: String,
    title: String,
    lead: String,
    label: String,
    button: String,
    state: AuthUiState,
    onSubmit: (String) -> Unit,
    onCancel: () -> Unit,
) {
    var code by rememberSaveable { mutableStateOf("") }
    Heading(kicker, title, lead)
    state.error?.let { ErrorNotice(stringResource(it.messageRes())) }
    DozorTextField(
        value = code, onValueChange = { code = it.take(8) }, label = label,
        error = issueText(state, Field.CODE), keyboardType = KeyboardType.NumberPassword, enabled = !state.busy,
        imeAction = ImeAction.Done, onImeAction = { onSubmit(code) }, monospace = true,
    )
    DozorButton(button, onClick = { onSubmit(code) }, busy = state.busy)
    DozorTextButton(stringResource(R.string.cancel), onClick = onCancel, enabled = !state.busy)
}

@Composable
private fun MfaScreen(state: AuthUiState, vm: AuthViewModel) {
    var useBackup by rememberSaveable { mutableStateOf(false) }
    if (useBackup) SecureWindow() // a backup code is on screen while it is typed
    var code by remember(useBackup) { mutableStateOf("") }
    val submit = { if (useBackup) vm.submitBackupCode(code) else vm.submitTotp(code) }
    Heading(
        stringResource(R.string.mfa_kicker),
        stringResource(R.string.mfa_title),
        stringResource(if (useBackup) R.string.mfa_lead_backup else R.string.mfa_lead_totp),
    )
    state.error?.let { error ->
        val text = stringResource(error.messageRes())
        // Tries left come only from the server header of a wrong code (see ErrorMapper.parseAttemptsLeft); no number, no counter.
        val left = state.attemptsLeft?.let { pluralStringResource(R.plurals.mfa_attempts_left, it, it) }
        ErrorNotice(if (left == null) text else "$text $left")
    }
    DozorTextField(
        value = code,
        onValueChange = { code = if (useBackup) it.take(40) else it.take(8) },
        label = stringResource(if (useBackup) R.string.mfa_backup_label else R.string.mfa_code_label),
        error = issueText(state, Field.CODE),
        keyboardType = if (useBackup) KeyboardType.Ascii else KeyboardType.NumberPassword,
        enabled = !state.busy, imeAction = ImeAction.Done, onImeAction = { submit() }, monospace = true,
    )
    DozorButton(stringResource(R.string.mfa_button), onClick = { submit() }, busy = state.busy)
    DozorTextButton(
        stringResource(if (useBackup) R.string.mfa_use_totp else R.string.mfa_use_backup),
        onClick = { useBackup = !useBackup }, enabled = !state.busy,
    )
    DozorTextButton(stringResource(R.string.cancel), onClick = { vm.goTo(AuthStep.SignIn) }, enabled = !state.busy)
}

@Composable
private fun RegionPicker(selected: Region, onSelect: (Region) -> Unit, enabled: Boolean) {
    val c = Dozor.colors
    Column(verticalArrangement = Arrangement.spacedBy(DozorSpacing.s2)) {
        Text(stringResource(R.string.region_label), style = Dozor.type.caption, color = c.textSecondary)
        Row(
            Modifier.fillMaxWidth().border(1.dp, c.outline, Dozor.shapes.md).padding(DozorSpacing.s1),
            horizontalArrangement = Arrangement.spacedBy(DozorSpacing.s1),
        ) {
            Region.entries.forEach { region ->
                val isSelected = region == selected
                Box(
                    Modifier
                        .weight(1f)
                        .heightIn(min = 44.dp)
                        .background(if (isSelected) c.fill else androidx.compose.ui.graphics.Color.Transparent, Dozor.shapes.sm)
                        .selectable(selected = isSelected, enabled = enabled, role = Role.RadioButton) { onSelect(region) },
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        stringResource(if (region == Region.RU) R.string.region_ru else R.string.region_eu),
                        style = Dozor.type.bodyMedium,
                        color = if (isSelected) c.text else c.textSecondary,
                    )
                }
            }
        }
    }
}
