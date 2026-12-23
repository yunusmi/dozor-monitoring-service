package dev.dozor.shell

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ShellLayoutTest {
    private val phone = ShellChrome(bottomBar = true, topBarBack = false, detailTitle = false)
    private val phoneDetail = ShellChrome(bottomBar = false, topBarBack = true, detailTitle = true)

    @Test
    fun phonesKeepOneColumn() {
        // Pixel 7 portrait, a small phone, and the same phones held sideways (wide but low).
        assertEquals(ShellLayout.Single, ShellLayout.of(412, 915))
        assertEquals(ShellLayout.Single, ShellLayout.of(360, 640))
        assertEquals(ShellLayout.Single, ShellLayout.of(915, 412))
        assertEquals(ShellLayout.Single, ShellLayout.of(640, 360))
    }

    @Test
    fun widthBoundaryIsExactlySixHundred() {
        assertEquals(PaneLayout.SINGLE, ShellLayout.of(599, 900).panes)
        val at = ShellLayout.of(600, 900)
        assertEquals(PaneLayout.LIST_DETAIL, at.panes)
        assertEquals(ShellLayout.LIST_PANE_MEDIUM_DP, at.listPaneWidthDp)
    }

    @Test
    fun heightBoundaryIsExactlyFourHundredEighty() {
        assertEquals(PaneLayout.SINGLE, ShellLayout.of(1280, 479).panes)
        assertEquals(PaneLayout.LIST_DETAIL, ShellLayout.of(1280, 480).panes)
    }

    @Test
    fun listPaneIsTheMockupsWidthFromExpanded() {
        assertEquals(ShellLayout.LIST_PANE_MEDIUM_DP, ShellLayout.of(839, 1000).listPaneWidthDp)
        assertEquals(ShellLayout.LIST_PANE_EXPANDED_DP, ShellLayout.of(840, 1000).listPaneWidthDp)
        // The M12 mockup: a 1180 x 820 tablet with a 360 list.
        val tablet = ShellLayout.of(1180, 820)
        assertEquals(PaneLayout.LIST_DETAIL, tablet.panes)
        assertEquals(360, tablet.listPaneWidthDp)
    }

    @Test
    fun detailKeepsAtLeastAPhonesWidthNextToTheList() {
        for (w in listOf(600, 700, 839, 840, 1000)) {
            val layout = ShellLayout.of(w, 800)
            assertTrue("width $w", w - layout.listPaneWidthDp >= 300)
        }
    }

    @Test
    fun unknownOrBrokenSizesFallBackToThePhoneLayout() {
        // Configuration.SCREEN_WIDTH_DP_UNDEFINED / SCREEN_HEIGHT_DP_UNDEFINED are 0.
        assertEquals(ShellLayout.Single, ShellLayout.of(0, 0))
        assertEquals(ShellLayout.Single, ShellLayout.of(1200, 0))
        assertEquals(ShellLayout.Single, ShellLayout.of(0, 1200))
        assertEquals(ShellLayout.Single, ShellLayout.of(-1, 900))
        assertEquals(ShellLayout.Single, ShellLayout.of(Int.MIN_VALUE, Int.MAX_VALUE))
        assertEquals(PaneLayout.LIST_DETAIL, ShellLayout.of(Int.MAX_VALUE, Int.MAX_VALUE).panes)
    }

    @Test
    fun onlyTabsWithADetailSplit() {
        val tablet = ShellLayout.of(1180, 820)
        assertTrue(tablet.splits(MainTab.Incidents))
        assertTrue(tablet.splits(MainTab.Services))
        assertFalse(tablet.splits(MainTab.OnCall))
        assertFalse(tablet.splits(MainTab.Profile))
        MainTab.entries.forEach { assertFalse(it.name, ShellLayout.Single.splits(it)) }
    }

    @Test
    fun phoneChromeIsUnchanged() {
        MainTab.entries.forEach { tab ->
            assertEquals(tab.name, phone, ShellLayout.Single.chrome(tab, detailOpen = false))
            assertEquals(tab.name, phoneDetail, ShellLayout.Single.chrome(tab, detailOpen = true))
        }
    }

    @Test
    fun tabletKeepsTheBottomBarAndPutsTheTitleInTheListPane() {
        // T-445 (M12): two panes have no top bar; the list pane carries the tab's title, the bottom bar stays.
        val panes = ShellChrome(bottomBar = true, topBarBack = false, detailTitle = false, topBar = false)
        val tablet = ShellLayout.of(1180, 820)
        for (tab in listOf(MainTab.Incidents, MainTab.Services)) {
            assertEquals(tab.name, panes, tablet.chrome(tab, detailOpen = true))
            assertEquals(tab.name, panes, tablet.chrome(tab, detailOpen = false))
        }
        assertTrue(phone.topBar)
        assertTrue(phoneDetail.topBar)
        // Tabs that do not split behave as on a phone.
        assertEquals(phone, tablet.chrome(MainTab.OnCall, detailOpen = false))
        assertEquals(phone, tablet.chrome(MainTab.Profile, detailOpen = false))
    }
}
