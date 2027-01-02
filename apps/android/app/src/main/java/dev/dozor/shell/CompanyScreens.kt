package dev.dozor.shell

import androidx.annotation.StringRes
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import dev.dozor.R
import dev.dozor.core.company.Company
import dev.dozor.core.company.CompanyNotice
import dev.dozor.core.company.CompanyRole
import dev.dozor.core.design.Dozor
import dev.dozor.core.design.DozorButton
import dev.dozor.core.design.DozorSpacing
import dev.dozor.core.design.DozorTextButton
import dev.dozor.core.design.ErrorNotice
import dev.dozor.core.design.contentWidth

/** The role as the person reads it (the same words as the web panel). */
@StringRes
fun CompanyRole.labelRes(): Int = when (this) {
    CompanyRole.OWNER -> R.string.role_owner
    CompanyRole.ADMIN -> R.string.role_admin
    CompanyRole.ENGINEER -> R.string.role_engineer
    CompanyRole.VIEWER -> R.string.role_viewer
    CompanyRole.UNKNOWN -> R.string.role_unknown
}

/** "CompanyApp · Инженер" (M5). */
@Composable
fun companyLine(company: Company): String =
    stringResource(R.string.company_role_line, company.label, stringResource(company.role.labelRes()))

/** Full screen while the companies are read for the first time. */
@Composable
fun CompanyLoadingScreen() {
    Box(Modifier.fillMaxSize().background(Dozor.colors.bg), contentAlignment = Alignment.Center) {
        CircularProgressIndicator(color = Dozor.colors.accent)
    }
}

/** The list could not be read and nothing is chosen yet: retry, or sign out. */
@Composable
fun CompanyLoadFailedScreen(onRetry: () -> Unit, onSignOut: () -> Unit) {
    CenteredPage {
        ErrorNotice(stringResource(R.string.company_load_failed))
        DozorButton(stringResource(R.string.company_retry), onClick = onRetry)
        DozorTextButton(stringResource(R.string.profile_signout), onClick = onSignOut)
    }
}

/** Several companies and no valid choice: the person picks one before any company screen opens. */
@Composable
fun CompanyPickerScreen(companies: List<Company>, onPick: (String) -> Unit, onSignOut: () -> Unit) {
    val c = Dozor.colors
    Box(Modifier.fillMaxSize().background(c.bg).safeDrawingPadding(), contentAlignment = Alignment.TopCenter) {
        Column(
            Modifier.contentWidth().fillMaxWidth().padding(DozorSpacing.s6),
            verticalArrangement = Arrangement.spacedBy(DozorSpacing.s4),
        ) {
            Text(
                stringResource(R.string.company_pick_title),
                style = Dozor.type.section,
                color = c.text,
                modifier = Modifier.semantics { heading() },
            )
            Text(stringResource(R.string.company_pick_body), style = Dozor.type.body, color = c.textSecondary)
            CompanyChoices(companies, selectedId = null, onPick = onPick, modifier = Modifier.weight(1f, fill = false))
            DozorTextButton(stringResource(R.string.profile_signout), onClick = onSignOut)
        }
    }
}

/** The switcher of the Profile tab. */
@Composable
fun CompanyPickerDialog(companies: List<Company>, currentId: String?, onPick: (String) -> Unit, onDismiss: () -> Unit) {
    val c = Dozor.colors
    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = c.surface,
        titleContentColor = c.text,
        textContentColor = c.textSecondary,
        title = { Text(stringResource(R.string.company_pick_title), style = Dozor.type.section) },
        text = { CompanyChoices(companies, currentId, onPick) },
        confirmButton = { DozorTextButton(stringResource(R.string.cancel), onClick = onDismiss) },
    )
}

/** The rows of a picker: the name and my role there; the current one is marked. */
@Composable
private fun CompanyChoices(companies: List<Company>, selectedId: String?, onPick: (String) -> Unit, modifier: Modifier = Modifier) {
    val c = Dozor.colors
    LazyColumn(
        modifier.fillMaxWidth().heightIn(max = 420.dp).selectableGroup(),
        verticalArrangement = Arrangement.spacedBy(DozorSpacing.s2),
    ) {
        items(companies, key = { it.id }) { company ->
            val selected = company.id == selectedId
            Column(
                Modifier
                    .fillMaxWidth()
                    .heightIn(min = DozorSpacing.minTouch)
                    .background(if (selected) c.navPill else Color.Transparent, Dozor.shapes.md)
                    .border(1.dp, if (selected) c.accent else c.outline, Dozor.shapes.md)
                    .selectable(selected = selected, role = Role.RadioButton, onClick = { onPick(company.id) })
                    .padding(horizontal = DozorSpacing.s6, vertical = DozorSpacing.s3),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                Text(company.label, style = Dozor.type.bodyMedium, color = if (selected) c.onProblem else c.text, maxLines = 2)
                Text(stringResource(company.role.labelRes()), style = Dozor.type.caption, color = c.textMuted)
            }
        }
    }
}

/** In place of a company tab when the person is in no company: nothing is asked of the server. */
@Composable
fun NoCompanyNotice() {
    val c = Dozor.colors
    Column(
        Modifier.fillMaxWidth().padding(top = DozorSpacing.s8),
        verticalArrangement = Arrangement.spacedBy(DozorSpacing.s3),
    ) {
        Text(stringResource(R.string.company_none_title), style = Dozor.type.section, color = c.text, modifier = Modifier.semantics { heading() })
        Text(stringResource(R.string.company_none_body), style = Dozor.type.body, color = c.textSecondary)
    }
}

/** Said once: the chosen company is gone for this person. */
@Composable
fun CompanyLostDialog(notice: CompanyNotice.Lost, onDismiss: () -> Unit) {
    val c = Dozor.colors
    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = c.surface,
        titleContentColor = c.text,
        textContentColor = c.textSecondary,
        title = { Text(stringResource(R.string.company_lost_title), style = Dozor.type.section) },
        text = {
            Text(
                if (notice.companyName.isBlank()) {
                    stringResource(R.string.company_lost_body_unnamed)
                } else {
                    stringResource(R.string.company_lost_body, notice.companyName)
                },
                style = Dozor.type.body,
            )
        },
        confirmButton = { DozorTextButton(stringResource(R.string.company_lost_ok), onClick = onDismiss) },
    )
}

@Composable
private fun CenteredPage(content: @Composable () -> Unit) {
    Box(Modifier.fillMaxSize().background(Dozor.colors.bg).safeDrawingPadding(), contentAlignment = Alignment.Center) {
        Column(
            Modifier.contentWidth().fillMaxWidth().padding(DozorSpacing.s6),
            verticalArrangement = Arrangement.spacedBy(DozorSpacing.s4),
        ) { content() }
    }
}
