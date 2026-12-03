package dev.dozor.core.design

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.unit.dp

/** Radii: sm 4, md 8 (buttons, inputs, cards), lg 14 (sheets, dialogs). */
@Immutable
class DozorShapes(
    val sm: RoundedCornerShape = RoundedCornerShape(4.dp),
    val md: RoundedCornerShape = RoundedCornerShape(8.dp),
    val lg: RoundedCornerShape = RoundedCornerShape(14.dp),
)

/** Spacing at the handoff density (0.7x): 2.8, 5.6, 8.4, 11.2, 16.8, 22.4 dp. */
@Immutable
object DozorSpacing {
    val s1 = 2.8.dp
    val s2 = 5.6.dp
    val s3 = 8.4.dp
    val s4 = 11.2.dp
    val s6 = 16.8.dp
    val s8 = 22.4.dp

    /** Fixed chrome sizes from the Android spec. */
    val topBarHeight = 64.dp
    val navIndicatorWidth = 64.dp
    val navIndicatorHeight = 32.dp

    /** Auth forms and placeholders do not stretch on tablets and large phones in landscape. */
    val contentMaxWidth = 480.dp

    /** Touch target. */
    val minTouch = 48.dp
}

private val LocalColors = staticCompositionLocalOf { dozorColors(dark = true) }
private val LocalType = staticCompositionLocalOf { dozorTypography() }
private val LocalShapes = staticCompositionLocalOf { DozorShapes() }

object Dozor {
    val colors: DozorColors
        @Composable @ReadOnlyComposable get() = LocalColors.current
    val type: DozorTypography
        @Composable @ReadOnlyComposable get() = LocalType.current
    val shapes: DozorShapes
        @Composable @ReadOnlyComposable get() = LocalShapes.current
}

@Composable
fun DozorTheme(
    dark: Boolean = isSystemInDarkTheme(),
    content: @Composable () -> Unit,
) {
    val colors = dozorColors(dark)
    val type = dozorTypography()
    val shapes = DozorShapes()
    // "Problem" is the accent in this design language; there is no red, so Material's error slot is the accent too.
    val scheme = if (dark) {
        darkColorScheme(
            primary = colors.accent, onPrimary = colors.onAccent,
            background = colors.bg, onBackground = colors.text,
            surface = colors.surface, onSurface = colors.text,
            surfaceVariant = colors.fill, onSurfaceVariant = colors.textSecondary,
            outline = colors.outline, outlineVariant = colors.divider,
            error = colors.accent, onError = colors.onAccent,
            secondaryContainer = colors.fill, onSecondaryContainer = colors.text,
        )
    } else {
        lightColorScheme(
            primary = colors.accent, onPrimary = colors.onAccent,
            background = colors.bg, onBackground = colors.text,
            surface = colors.surface, onSurface = colors.text,
            surfaceVariant = colors.fill, onSurfaceVariant = colors.textSecondary,
            outline = colors.outline, outlineVariant = colors.divider,
            error = colors.accent, onError = colors.onAccent,
            secondaryContainer = colors.fill, onSecondaryContainer = colors.text,
        )
    }
    CompositionLocalProvider(LocalColors provides colors, LocalType provides type, LocalShapes provides shapes) {
        MaterialTheme(
            colorScheme = scheme,
            typography = materialTypography(type),
            shapes = Shapes(small = shapes.sm, medium = shapes.md, large = shapes.lg),
            content = content,
        )
    }
}
