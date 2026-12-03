package dev.dozor.core.design

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.ButtonDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import dev.dozor.R

/** Primary action: an accent OUTLINE, never a filled slab (the accent is a line, not an area). Min height 48dp. */
@Composable
fun DozorButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    busy: Boolean = false,
) {
    val c = Dozor.colors
    OutlinedButton(
        onClick = onClick,
        enabled = enabled && !busy,
        modifier = modifier.fillMaxWidth().heightIn(min = DozorSpacing.minTouch),
        shape = Dozor.shapes.md,
        border = BorderStroke(1.dp, if (enabled) c.accent else c.outline),
        colors = ButtonDefaults.outlinedButtonColors(contentColor = c.text, disabledContentColor = c.textMuted),
    ) {
        if (busy) {
            CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp, color = c.accent)
        } else {
            Text(text, style = Dozor.type.bodyMedium)
        }
    }
}

@Composable
fun DozorTextButton(text: String, onClick: () -> Unit, modifier: Modifier = Modifier, enabled: Boolean = true) {
    TextButton(
        onClick = onClick,
        enabled = enabled,
        modifier = modifier.heightIn(min = DozorSpacing.minTouch),
        colors = ButtonDefaults.textButtonColors(contentColor = Dozor.colors.link, disabledContentColor = Dozor.colors.textMuted),
    ) { Text(text, style = Dozor.type.bodyMedium) }
}

/** Uppercase small label above a title. */
@Composable
fun Kicker(text: String, modifier: Modifier = Modifier) {
    Text(text.uppercase(), style = Dozor.type.kicker, color = Dozor.colors.textMuted, modifier = modifier)
}

/** A field with its label above, an error line below (announced to screen readers). */
@Composable
fun DozorTextField(
    value: String,
    onValueChange: (String) -> Unit,
    label: String,
    modifier: Modifier = Modifier,
    error: String? = null,
    keyboardType: KeyboardType = KeyboardType.Text,
    imeAction: androidx.compose.ui.text.input.ImeAction = androidx.compose.ui.text.input.ImeAction.Next,
    onImeAction: () -> Unit = {},
    enabled: Boolean = true,
    singleLine: Boolean = true,
    secret: Boolean = false,
    monospace: Boolean = false,
) {
    val c = Dozor.colors
    var revealed by remember { mutableStateOf(false) }
    Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(DozorSpacing.s2)) {
        Text(label, style = Dozor.type.caption, color = c.textSecondary)
        OutlinedTextField(
            value = value,
            onValueChange = onValueChange,
            modifier = Modifier.fillMaxWidth().heightIn(min = DozorSpacing.minTouch),
            enabled = enabled,
            singleLine = singleLine,
            isError = error != null,
            textStyle = if (monospace) Dozor.type.mono.copy(color = c.text) else Dozor.type.body.copy(color = c.text),
            shape = Dozor.shapes.md,
            visualTransformation = if (secret && !revealed) PasswordVisualTransformation() else VisualTransformation.None,
            keyboardOptions = KeyboardOptions(
                keyboardType = if (secret) KeyboardType.Password else keyboardType,
                imeAction = imeAction,
                autoCorrectEnabled = false,
            ),
            keyboardActions = KeyboardActions(onAny = { onImeAction() }),
            trailingIcon = if (secret) {
                {
                    IconButton(onClick = { revealed = !revealed }) {
                        Icon(
                            painterResource(if (revealed) R.drawable.ph_eye_slash else R.drawable.ph_eye),
                            contentDescription = stringResource(if (revealed) R.string.password_hide else R.string.password_show),
                            modifier = Modifier.size(20.dp),
                        )
                    }
                }
            } else null,
            colors = OutlinedTextFieldDefaults.colors(
                focusedBorderColor = c.accent,
                unfocusedBorderColor = c.outline,
                errorBorderColor = c.accent,
                cursorColor = c.accent,
                focusedTextColor = c.text,
                unfocusedTextColor = c.text,
                errorTextColor = c.text,
                focusedContainerColor = c.surface,
                unfocusedContainerColor = c.surface,
                errorContainerColor = c.surface,
                focusedTrailingIconColor = c.textSecondary,
                unfocusedTrailingIconColor = c.textSecondary,
                errorTrailingIconColor = c.textSecondary,
            ),
        )
        if (error != null) {
            Text(error, style = Dozor.type.caption, color = c.onProblem, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
        }
    }
}

/** A message block for a failed action: accent outline and text, announced assertively. */
@Composable
fun ErrorNotice(text: String, modifier: Modifier = Modifier) {
    val c = Dozor.colors
    Box(
        modifier
            .fillMaxWidth()
            .border(1.dp, c.accent, Dozor.shapes.md)
            .semantics { liveRegion = LiveRegionMode.Assertive },
    ) {
        Text(text, style = Dozor.type.body, color = c.onProblem, modifier = Modifier.padding(DozorSpacing.s4))
    }
}

/** A card on the surface colour with the 1px outline of the design system. */
@Composable
fun DozorCard(modifier: Modifier = Modifier, content: @Composable () -> Unit) {
    val c = Dozor.colors
    Column(
        modifier
            .fillMaxWidth()
            .border(1.dp, c.outline, Dozor.shapes.md),
    ) { content() }
}

/** 64dp top bar of the Android spec: optional back button, title. */
@Composable
fun DozorTopBar(title: String, modifier: Modifier = Modifier, onBack: (() -> Unit)? = null) {
    val c = Dozor.colors
    Row(
        modifier.fillMaxWidth().height(DozorSpacing.topBarHeight),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (onBack != null) {
            IconButton(onClick = onBack, modifier = Modifier.size(DozorSpacing.minTouch)) {
                Icon(
                    painterResource(R.drawable.ph_caret_left),
                    contentDescription = stringResource(R.string.back),
                    tint = c.text,
                    modifier = Modifier.size(22.dp),
                )
            }
        } else {
            Spacer(Modifier.size(DozorSpacing.s6))
        }
        Text(title, style = Dozor.type.section, color = c.text, maxLines = 1)
    }
}

fun Modifier.contentWidth(): Modifier = this.widthIn(max = DozorSpacing.contentMaxWidth)
