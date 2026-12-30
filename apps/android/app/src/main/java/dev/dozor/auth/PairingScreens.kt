package dev.dozor.auth

import android.text.format.DateFormat
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import dev.dozor.BuildConfig
import dev.dozor.R
import dev.dozor.core.api.Region
import dev.dozor.core.design.Dozor
import dev.dozor.core.design.DozorButton
import dev.dozor.core.design.DozorSpacing
import dev.dozor.core.design.DozorTextButton
import dev.dozor.core.design.ErrorNotice
import dev.dozor.core.design.Kicker
import kotlinx.coroutines.delay
import java.util.Date

/** M1 "или · Сканировать QR из веб-панели", plus why the last QR sign-in stopped. */
@Composable
internal fun PairingEntry(state: AuthUiState, vm: AuthViewModel) {
    val context = LocalContext.current
    val c = Dozor.colors
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(DozorSpacing.s3)) {
        Box(Modifier.weight(1f).height(1.dp).background(c.outline))
        Text(stringResource(R.string.pair_or), style = Dozor.type.caption, color = c.textMuted)
        Box(Modifier.weight(1f).height(1.dp).background(c.outline))
    }
    state.pairingIssue?.let { ErrorNotice(pairingIssueText(it)) }
    OutlinedButton(
        onClick = { QrScanner.start(context, onScanned = vm::onScanned, onUnavailable = vm::onScannerUnavailable) },
        enabled = !state.busy,
        modifier = Modifier.fillMaxWidth().heightIn(min = DozorSpacing.minTouch),
        shape = Dozor.shapes.md,
        border = BorderStroke(1.dp, c.outline),
        colors = ButtonDefaults.outlinedButtonColors(contentColor = c.text, disabledContentColor = c.textMuted),
    ) {
        Icon(painterResource(R.drawable.ph_qr_code), contentDescription = null, modifier = Modifier.size(20.dp))
        Box(Modifier.width(DozorSpacing.s2))
        Text(stringResource(R.string.pair_scan_button), style = Dozor.type.bodyMedium)
    }
}

/** The server of a checked QR code, shown before anything is sent; "Войти" sends the code, Cancel and Back drop it. */
@Composable
internal fun PairConfirmScreen(step: AuthStep.PairConfirm, state: AuthUiState, config: AuthFlowConfig, vm: AuthViewModel) {
    val pairing = step.pairing
    val c = Dozor.colors
    // The local life of the code: at the deadline it is dropped. Re-armed when a request ends, so a failed try still expires.
    LaunchedEffect(pairing, state.busy) {
        val wait = pairing.deadline - System.currentTimeMillis()
        if (wait > 0) delay(wait)
        vm.checkPairingLife()
    }
    Column(verticalArrangement = Arrangement.spacedBy(DozorSpacing.s2)) {
        Kicker(stringResource(R.string.pair_kicker))
        Text(stringResource(R.string.pair_title), style = Dozor.type.title, color = c.text)
        Text(stringResource(R.string.pair_lead), style = Dozor.type.body, color = c.textSecondary)
    }
    Column(
        Modifier.fillMaxWidth().border(1.dp, c.outline, Dozor.shapes.md).padding(DozorSpacing.s4),
        verticalArrangement = Arrangement.spacedBy(DozorSpacing.s1),
    ) {
        Text(stringResource(R.string.pair_server_label), style = Dozor.type.caption, color = c.textSecondary)
        when (val target = pairing.target) {
            is PairingTarget.RegionServer -> {
                Text(target.region.host, style = Dozor.type.bodyMedium, color = c.text)
                if (config.showRegionPicker) Text(stringResource(regionName(target.region)), style = Dozor.type.caption, color = c.textSecondary)
            }
            PairingTarget.CurrentServer -> if (BuildConfig.LOCAL_BACKEND) {
                // The build script allows only http(s)://10.0.2.2[:port] here.
                Text(BuildConfig.API_BASE_URL.substringAfter("://").trimEnd('/'), style = Dozor.type.bodyMedium, color = c.text)
                Text(stringResource(R.string.pair_server_local), style = Dozor.type.caption, color = c.textSecondary)
            } else {
                Text(config.server.origin.substringAfter("://"), style = Dozor.type.bodyMedium, color = c.text)
                if (config.showRegionPicker) Text(stringResource(regionName(config.region)), style = Dozor.type.caption, color = c.textSecondary)
            }
        }
    }
    val until = DateFormat.getTimeFormat(LocalContext.current).format(Date(pairing.deadline))
    Text(stringResource(R.string.pair_valid_until, until), style = Dozor.type.caption, color = c.textMuted)
    state.error?.let { ErrorNotice(stringResource(it.messageRes())) }
    DozorButton(stringResource(R.string.pair_confirm_button), onClick = { vm.confirmPairing(config.onRegionChange) }, busy = state.busy)
    DozorTextButton(stringResource(R.string.cancel), onClick = { vm.goTo(AuthStep.SignIn) }, enabled = !state.busy)
}

private fun regionName(region: Region): Int = if (region == Region.RU) R.string.region_ru else R.string.region_eu

@Composable
private fun pairingIssueText(issue: PairingIssue): String = when (issue) {
    PairingIssue.NotDozor -> stringResource(R.string.pair_issue_not_dozor)
    is PairingIssue.ForeignServer ->
        issue.host?.let { stringResource(R.string.pair_issue_foreign, it) } ?: stringResource(R.string.pair_issue_foreign_unknown)
    PairingIssue.Expired -> stringResource(R.string.pair_issue_expired)
    PairingIssue.Rejected -> stringResource(R.string.pair_issue_rejected)
    PairingIssue.ScannerUnavailable -> stringResource(R.string.pair_issue_unavailable)
}
