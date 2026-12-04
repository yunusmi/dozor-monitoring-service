package dev.dozor.widgets

import kotlinx.serialization.Serializable

/**
 * What the home-screen widgets show (D6). Plain data, no secrets: counts, one incident title, a time. The app writes it
 * after a successful load ([WidgetSink]); the widgets only read it. Nothing here is fetched by a widget itself.
 */
@Serializable
data class ServicesWidgetData(
    val envName: String,
    val ok: Int,
    val total: Int,
    /** One entry per service, in display order: true = healthy. At most [MAX_BARS] are kept. */
    val bars: List<Boolean>,
    val updatedAtMillis: Long,
) {
    companion object {
        const val MAX_BARS = 16
    }
}

@Serializable
data class IncidentWidgetData(
    val number: Int,
    val title: String,
    val critical: Boolean,
    val startedAtMillis: Long?,
    val openCount: Int,
    /** Open incidents nobody has taken yet (what the "take" tile counts). Default keeps older stored values readable. */
    val untakenCount: Int = 0,
    val updatedAtMillis: Long,
)

@Serializable
data class OnCallWidgetData(
    /** True while the signed-in user is on call right now; then [untilMillis] is the end of the shift. */
    val onCallNow: Boolean,
    /** Start of the next shift of the user (when not on call), or the end of the current one (when on call). */
    val atMillis: Long?,
    /** IANA zone of the schedule the times belong to. */
    val zoneId: String,
    val updatedAtMillis: Long,
)

/** Where the screens publish widget data. The default does nothing (tests, previews). */
interface WidgetSink {
    fun publishServices(userId: String, data: ServicesWidgetData?)
    fun publishIncident(userId: String, data: IncidentWidgetData?)
    fun publishOnCall(userId: String, data: OnCallWidgetData?)

    object None : WidgetSink {
        override fun publishServices(userId: String, data: ServicesWidgetData?) = Unit
        override fun publishIncident(userId: String, data: IncidentWidgetData?) = Unit
        override fun publishOnCall(userId: String, data: OnCallWidgetData?) = Unit
    }
}
