package dev.dozor.core.design

import androidx.compose.runtime.Immutable
import androidx.compose.ui.graphics.Color

/**
 * Nocturne tokens (design_handoff README, "Design tokens"). The dark theme is the base; the light theme uses the same
 * semantics with the neutral and accent scales inverted (100 <-> 900).
 * Principle: healthy is grey and quiet, a problem is the accent (line, dot, outline, glow), never a large fill.
 */
private val Neutral = listOf(
    0xFFF3F5FE, 0xFFE4E7F5, 0xFFCFD3E5, 0xFFB2B6CA, 0xFF9397AB, 0xFF75798C, 0xFF595D6C, 0xFF3F424D, 0xFF292B31,
).map { Color(it) } // index 0 = step 100 ... index 8 = step 900

private val Accent = listOf(
    0xFFF5F4FF, 0xFFE7E5FE, 0xFFD2CEFD, 0xFFB5ABFC, 0xFF968AE0, 0xFF796CBF, 0xFF5D5294, 0xFF423A6A, 0xFF2B2741,
).map { Color(it) }

@Immutable
class DozorColors(
    val isDark: Boolean,
    val bg: Color,
    val surface: Color,
    val text: Color,
    /** Secondary text (neutral 300/400). */
    val textSecondary: Color,
    /** Captions, hints (neutral 400/500). */
    val textMuted: Color,
    val accent: Color,
    /** Links (accent 300). */
    val link: Color,
    /** Text on a problem (accent 200). */
    val onProblem: Color,
    /** Active item and tag fills (neutral 800). */
    val fill: Color,
    /** Outlines (neutral 700). */
    val outline: Color,
    /** Row divider: rgba(233,233,237,.16) in dark, the text colour at the same alpha in light. */
    val divider: Color,
    /** Healthy dot or bar (neutral 500/600). */
    val healthy: Color,
    /** Text or icon on an accent-filled control. */
    val onAccent: Color,
    /** Active bottom-navigation pill (accent 800). */
    val navPill: Color,
    /** Inactive navigation items (neutral 400). */
    val navInactive: Color,
)

/** Step n in 1..9 (n*100) of the dark scale; the light theme reads the mirrored step. */
private fun neutral(step: Int, dark: Boolean) = Neutral[if (dark) step - 1 else 9 - step]
private fun accent(step: Int, dark: Boolean) = Accent[if (dark) step - 1 else 9 - step]

/** Same semantic steps in both themes; the light theme reads the mirrored scale value. */
fun dozorColors(dark: Boolean): DozorColors =
    DozorColors(
        isDark = dark,
        bg = if (dark) Color(0xFF161826) else Color(0xFFE4E7F5),
        surface = if (dark) Color(0xFF232532) else Color(0xFFF3F5FE),
        text = if (dark) Color(0xFFE9E9ED) else Color(0xFF292B31),
        textSecondary = neutral(3, dark),
        textMuted = neutral(5, dark),
        accent = if (dark) Color(0xFF9184D9) else Color(0xFF796CBF),
        link = accent(3, dark),
        onProblem = accent(2, dark),
        fill = neutral(8, dark),
        outline = neutral(7, dark),
        divider = if (dark) Color(0xFFE9E9ED).copy(alpha = 0.16f) else Color(0xFF292B31).copy(alpha = 0.16f),
        healthy = neutral(6, dark),
        navPill = accent(8, dark),
        navInactive = neutral(4, dark),
        onAccent = if (dark) Color(0xFF161826) else Color(0xFFF3F5FE),
    )
