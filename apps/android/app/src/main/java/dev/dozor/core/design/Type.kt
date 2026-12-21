package dev.dozor.core.design

import androidx.compose.material3.Typography
import androidx.compose.runtime.Immutable
import androidx.compose.ui.text.ExperimentalTextApi
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontVariation
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp
import dev.dozor.R

/** Inter (variable font in res/font/inter.ttf, OFL). Weights stay 400 and 500: headings are never bolder than 500. */
@OptIn(ExperimentalTextApi::class)
val InterFamily = FontFamily(
    Font(R.font.inter, FontWeight.Normal, variationSettings = FontVariation.Settings(FontVariation.weight(400))),
    Font(R.font.inter, FontWeight.Medium, variationSettings = FontVariation.Settings(FontVariation.weight(500))),
)

@Immutable
class DozorTypography(
    /** Page and top-bar title 22/500. */
    val title: TextStyle,
    /** Section title 18/500. */
    val section: TextStyle,
    /** Body 14. */
    val body: TextStyle,
    val bodyMedium: TextStyle,
    /** Captions 12. */
    val caption: TextStyle,
    /** Kicker: 11 uppercase, letter-spacing .08em. */
    val kicker: TextStyle,
    /** Code and secrets: monospace 13. */
    val mono: TextStyle,
)

fun dozorTypography(): DozorTypography {
    fun style(size: Int, weight: FontWeight, line: Int, spacing: Float = 0f) = TextStyle(
        fontFamily = InterFamily,
        fontWeight = weight,
        fontSize = size.sp,
        lineHeight = line.sp,
        letterSpacing = spacing.em,
    )
    return DozorTypography(
        title = style(22, FontWeight.Medium, 28, -0.01f),
        section = style(18, FontWeight.Medium, 24),
        body = style(14, FontWeight.Normal, 20),
        bodyMedium = style(14, FontWeight.Medium, 20),
        caption = style(12, FontWeight.Normal, 16),
        kicker = style(11, FontWeight.Medium, 14, 0.08f),
        mono = TextStyle(fontFamily = FontFamily.Monospace, fontSize = 13.sp, lineHeight = 18.sp),
    )
}

/** Material3 slots mapped to the same styles so stock components (text fields, buttons) read the tokens. */
fun materialTypography(t: DozorTypography): Typography = Typography(
    headlineSmall = t.title,
    titleMedium = t.section,
    bodyLarge = t.body,
    bodyMedium = t.body,
    bodySmall = t.caption,
    labelLarge = t.bodyMedium,
    labelMedium = t.caption,
    labelSmall = t.kicker,
)
