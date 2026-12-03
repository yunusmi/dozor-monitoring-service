package dev.dozor.auth

import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import dev.dozor.R
import dev.dozor.core.design.Dozor
import dev.dozor.core.design.DozorButton
import dev.dozor.core.design.DozorSpacing
import dev.dozor.core.design.DozorTextButton
import dev.dozor.core.design.DozorTextField
import dev.dozor.core.design.DozorTopBar
import dev.dozor.core.design.ErrorNotice
import dev.dozor.core.design.contentWidth

/**
 * Turn on TOTP: start, secret, confirmation code, backup codes. The secret and the codes are shown only inside
 * [SecureWindow] (FLAG_SECURE): no screenshots or recents thumbnail. Nothing is copied to the clipboard.
 */
@Composable
fun MfaSetupScreen(vm: MfaSetupViewModel, onClose: () -> Unit) {
    val state by vm.state.collectAsState()
    BackHandler { onClose() }
    if (state.showsSecret) SecureWindow()

    Column(Modifier.fillMaxSize().background(Dozor.colors.bg).safeDrawingPadding().imePadding()) {
        DozorTopBar(stringResource(R.string.mfa_setup_title), onBack = onClose)
        Box(Modifier.fillMaxSize().verticalScroll(rememberScrollState()), contentAlignment = Alignment.TopCenter) {
            Column(
                Modifier.contentWidth().fillMaxWidth().padding(horizontal = DozorSpacing.s8, vertical = DozorSpacing.s6),
                verticalArrangement = Arrangement.spacedBy(DozorSpacing.s6),
            ) {
                state.error?.let { ErrorNotice(stringResource(it.messageRes())) }
                when (val step = state.step) {
                    MfaSetupStep.Intro -> {
                        Text(stringResource(R.string.mfa_setup_intro), style = Dozor.type.body, color = Dozor.colors.textSecondary)
                        DozorButton(stringResource(R.string.mfa_setup_start), onClick = vm::start, busy = state.busy)
                    }
                    is MfaSetupStep.Secret -> SecretStep(step.setup, state, vm)
                    is MfaSetupStep.BackupCodes -> CodesStep(step.codes, onClose)
                }
            }
        }
    }
}

@Composable
private fun SecretStep(setup: MfaSetup, state: MfaSetupUiState, vm: MfaSetupViewModel) {
    val c = Dozor.colors
    val context = LocalContext.current
    var code by remember { mutableStateOf("") }
    var noApp by remember { mutableStateOf(false) }
    Text(stringResource(R.string.mfa_setup_secret_hint), style = Dozor.type.body, color = c.textSecondary)
    Text(
        setup.secret,
        style = Dozor.type.mono,
        color = c.text,
        modifier = Modifier.fillMaxWidth().border(1.dp, c.outline, Dozor.shapes.md).padding(DozorSpacing.s4),
    )
    DozorTextButton(stringResource(R.string.mfa_setup_open_app), onClick = {
        try {
            context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(setup.otpauthUrl)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (e: ActivityNotFoundException) {
            noApp = true
        }
    })
    if (noApp) Text(stringResource(R.string.mfa_setup_no_app), style = Dozor.type.caption, color = c.onProblem)
    DozorTextField(
        value = code, onValueChange = { code = it.take(8) }, label = stringResource(R.string.mfa_code_label),
        error = state.issue?.let { stringResource(it.messageRes(Field.CODE)) },
        keyboardType = KeyboardType.NumberPassword, imeAction = ImeAction.Done, onImeAction = { vm.confirm(code) },
        enabled = !state.busy, monospace = true,
    )
    DozorButton(stringResource(R.string.mfa_setup_confirm), onClick = { vm.confirm(code) }, busy = state.busy)
}

@Composable
private fun CodesStep(codes: List<String>, onDone: () -> Unit) {
    val c = Dozor.colors
    Text(stringResource(R.string.mfa_codes_hint), style = Dozor.type.body, color = c.textSecondary)
    Column(
        Modifier.fillMaxWidth().border(1.dp, c.outline, Dozor.shapes.md).padding(DozorSpacing.s4),
        verticalArrangement = Arrangement.spacedBy(DozorSpacing.s3),
    ) {
        codes.forEach { Text(it, style = Dozor.type.mono, color = c.text) }
    }
    DozorButton(stringResource(R.string.mfa_codes_done), onClick = onDone)
}
