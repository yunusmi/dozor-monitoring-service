package dev.dozor.auth

import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import dev.dozor.R
import dev.dozor.core.design.Dozor
import dev.dozor.core.design.DozorSpacing

/** Shows which fake accounts exist. The `live` flavor has an empty version of this function. */
@Composable
fun DemoHint() {
    val c = Dozor.colors
    Column(
        Modifier.fillMaxWidth().border(1.dp, c.outline, Dozor.shapes.md).padding(DozorSpacing.s4),
        verticalArrangement = Arrangement.spacedBy(DozorSpacing.s2),
    ) {
        Text(stringResource(R.string.demo_title), style = Dozor.type.bodyMedium, color = c.text)
        Text(
            stringResource(R.string.demo_hint, FakeAuthSource.DEMO_EMAIL, FakeAuthSource.MFA_EMAIL, FakeAuthSource.DEMO_PASSWORD),
            style = Dozor.type.caption,
            color = c.textSecondary,
        )
    }
}
