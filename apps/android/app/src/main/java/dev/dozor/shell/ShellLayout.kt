package dev.dozor.shell

/** One column (phones, as before T-404) or the list and its detail side by side (tablets, M12). */
enum class PaneLayout { SINGLE, LIST_DETAIL }

/**
 * T-404 (M12 "Планшет"): which layout the signed-in shell uses for a window, decided from the window size in dp only (no
 * window-size-class library, Q-127). Pure, so it is unit-tested; the shell reads the size from `LocalConfiguration`.
 *
 * - Two panes from [TWO_PANE_MIN_WIDTH_DP] wide (the acceptance of T-404; the Material "medium" width), but only when the window
 *   is also at least [TWO_PANE_MIN_HEIGHT_DP] high: a phone held sideways (about 800 x 360) stays the phone layout.
 * - The list pane is [LIST_PANE_EXPANDED_DP] wide (the mockup's 360) from [EXPANDED_MIN_WIDTH_DP], else [LIST_PANE_MEDIUM_DP], so a
 *   600 dp window still leaves the detail a phone's width.
 * - An unknown size (`Configuration.SCREEN_WIDTH_DP_UNDEFINED` is 0) or a negative one is the phone layout: fail to what has
 *   always worked.
 * - The M12 mockup shows no navigation rail, so the bottom bar stays (see [chrome]).
 */
data class ShellLayout(
    val panes: PaneLayout,
    /** Width of the list pane in dp; 0 in the single layout. */
    val listPaneWidthDp: Int,
) {
    /** Whether [tab] shows list and detail side by side. Only tabs with a detail screen split: Incidents (D3 | D4), Services (M3 | M4). */
    fun splits(tab: MainTab): Boolean = panes == PaneLayout.LIST_DETAIL && tab in SPLIT_TABS

    /**
     * The top and bottom bars for [tab]; [detailOpen] is whether that tab has a detail open (an incident or a service).
     * A phone hides the bottom bar and offers Back in the top bar while a detail is open (unchanged); in two panes the list stays
     * on screen, so the bottom bar stays. T-445: in two panes there is no top bar either (M12 has none): the list pane carries the
     * tab's title as its own heading, and the detail shows its own title.
     */
    fun chrome(tab: MainTab, detailOpen: Boolean): ShellChrome =
        if (splits(tab)) {
            ShellChrome(bottomBar = true, topBarBack = false, detailTitle = false, topBar = false)
        } else {
            ShellChrome(bottomBar = !detailOpen, topBarBack = detailOpen, detailTitle = detailOpen)
        }

    companion object {
        const val TWO_PANE_MIN_WIDTH_DP = 600
        const val TWO_PANE_MIN_HEIGHT_DP = 480
        const val EXPANDED_MIN_WIDTH_DP = 840
        const val LIST_PANE_MEDIUM_DP = 300
        const val LIST_PANE_EXPANDED_DP = 360

        /** Readable width of the detail pane's content on a wide tablet. */
        const val DETAIL_MAX_WIDTH_DP = 720

        private val SPLIT_TABS = setOf(MainTab.Incidents, MainTab.Services)

        val Single = ShellLayout(PaneLayout.SINGLE, 0)

        fun of(widthDp: Int, heightDp: Int): ShellLayout = when {
            widthDp < TWO_PANE_MIN_WIDTH_DP || heightDp < TWO_PANE_MIN_HEIGHT_DP -> Single
            widthDp >= EXPANDED_MIN_WIDTH_DP -> ShellLayout(PaneLayout.LIST_DETAIL, LIST_PANE_EXPANDED_DP)
            else -> ShellLayout(PaneLayout.LIST_DETAIL, LIST_PANE_MEDIUM_DP)
        }
    }
}

/**
 * What the shell's bars show: the bottom navigation, a Back arrow in the top bar, the detail's title instead of the tab's, and
 * whether there is a top bar at all (false: only the status-bar inset is kept, the list pane has the heading).
 */
data class ShellChrome(val bottomBar: Boolean, val topBarBack: Boolean, val detailTitle: Boolean, val topBar: Boolean = true)
