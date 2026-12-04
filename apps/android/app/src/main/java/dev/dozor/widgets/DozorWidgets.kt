package dev.dozor.widgets

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.widget.RemoteViews
import dev.dozor.MainActivity
import dev.dozor.R
import dev.dozor.incidents.Age
import dev.dozor.incidents.AgeUnit
import dev.dozor.incidents.Ages
import dev.dozor.oncall.OnCallTime

/**
 * D6 home-screen widgets, plain `RemoteViews` and `AppWidgetProvider` (no Glance). A widget never calls the API: it draws what
 * the app stored after its last successful load ([WidgetStore]). Tapping any of them opens the app.
 */
interface WidgetRenderer {
    fun build(context: Context, snapshot: WidgetSnapshot, now: Long): RemoteViews
}

private fun openApp(context: Context): PendingIntent =
    PendingIntent.getActivity(
        context,
        0,
        Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )

private fun ageText(context: Context, age: Age?): String {
    if (age == null) return ""
    return when (age.unit) {
        AgeUnit.NOW -> context.getString(R.string.age_now)
        AgeUnit.MINUTES -> context.getString(R.string.age_minutes, age.value.toInt())
        AgeUnit.HOURS -> context.getString(R.string.age_hours, age.value.toInt())
        AgeUnit.DAYS -> context.getString(R.string.age_days, age.value.toInt())
    }
}

/** `пт 10:00`; the offset is added only when the schedule zone reads differently from the phone's zone. */
private fun timeText(context: Context, millis: Long, zoneId: String): String {
    val zone = OnCallTime.zone(zoneId)
    val lang = context.getString(R.string.lang_code)
    val base = OnCallTime.formatShort(millis, zone, lang)
    val local = java.time.ZoneId.systemDefault()
    return if (OnCallTime.offsetLabel(millis, zone) == OnCallTime.offsetLabel(millis, local)) base else base + " (" + OnCallTime.offsetLabel(millis, zone) + ")"
}

private fun relText(context: Context, rel: Rel): String = when (rel.unit) {
    RelUnit.SOON -> context.getString(R.string.widget_oncall_soon)
    RelUnit.MINUTES -> context.resources.getQuantityString(R.plurals.widget_minutes, rel.value, rel.value)
    RelUnit.HOURS -> context.resources.getQuantityString(R.plurals.widget_hours, rel.value, rel.value)
    RelUnit.DAYS -> context.resources.getQuantityString(R.plurals.widget_days, rel.value, rel.value)
}

object StatusRenderer : WidgetRenderer {
    override fun build(context: Context, snapshot: WidgetSnapshot, now: Long): RemoteViews {
        val v = RemoteViews(context.packageName, R.layout.widget_status)
        v.setOnClickPendingIntent(R.id.widget_root, openApp(context))
        val data = snapshot.services
        if (!WidgetLogic.signedIn(snapshot) || data == null) {
            v.setTextViewText(R.id.widget_title, context.getString(R.string.app_name))
            v.setTextViewText(R.id.widget_updated, "")
            v.setTextViewText(R.id.widget_summary, context.getString(if (WidgetLogic.signedIn(snapshot)) R.string.widget_open_app else R.string.widget_sign_in))
            v.removeAllViews(R.id.widget_bars)
            v.setTextViewText(R.id.widget_incident, "")
            return v
        }
        v.setTextViewText(R.id.widget_title, context.getString(R.string.widget_status_title, data.envName))
        v.setTextViewText(R.id.widget_updated, context.getString(R.string.widget_updated, ageText(context, Ages.of(data.updatedAtMillis, now))))
        v.setTextViewText(R.id.widget_summary, context.getString(R.string.services_summary, data.ok, data.total))
        v.removeAllViews(R.id.widget_bars)
        for (healthy in data.bars.take(ServicesWidgetData.MAX_BARS)) {
            v.addView(R.id.widget_bars, RemoteViews(context.packageName, if (healthy) R.layout.widget_bar_ok else R.layout.widget_bar_bad))
        }
        val incident = snapshot.incident
        v.setTextViewText(
            R.id.widget_incident,
            if (incident == null) {
                context.getString(R.string.widget_no_incidents)
            } else {
                val age = ageText(context, Ages.of(incident.startedAtMillis, now))
                // A blank title would print INC-n twice: the number alone then stands for it.
                if (incident.title.isBlank()) {
                    context.getString(R.string.incident_number, incident.number) + " · " + age
                } else {
                    context.getString(R.string.widget_incident_line, incident.title, incident.number, age)
                }
            },
        )
        return v
    }
}

object OnCallRenderer : WidgetRenderer {
    override fun build(context: Context, snapshot: WidgetSnapshot, now: Long): RemoteViews {
        val v = RemoteViews(context.packageName, R.layout.widget_oncall)
        v.setOnClickPendingIntent(R.id.widget_root, openApp(context))
        v.setTextViewText(R.id.widget_label, context.getString(R.string.widget_oncall_label))
        if (!WidgetLogic.signedIn(snapshot)) {
            v.setTextViewText(R.id.widget_value, context.getString(R.string.widget_sign_in))
            v.setTextViewText(R.id.widget_detail, "")
            return v
        }
        val data = snapshot.onCall
        val zone = data?.zoneId ?: "UTC"
        when (val view = WidgetLogic.onCallView(data, now)) {
            is OnCallView.Now -> {
                v.setTextViewText(R.id.widget_value, context.getString(R.string.widget_oncall_now))
                v.setTextViewText(R.id.widget_detail, context.getString(R.string.oncall_until, timeText(context, view.atMillis, zone)))
            }
            is OnCallView.Next -> {
                val rel = WidgetLogic.relative(view.atMillis - now)
                v.setTextViewText(
                    R.id.widget_value,
                    if (rel.unit == RelUnit.SOON) relText(context, rel) else context.getString(R.string.widget_oncall_in, relText(context, rel)),
                )
                v.setTextViewText(R.id.widget_detail, timeText(context, view.atMillis, zone))
            }
            OnCallView.NoShift -> {
                v.setTextViewText(R.id.widget_value, context.getString(R.string.widget_oncall_none))
                v.setTextViewText(R.id.widget_detail, "")
            }
            OnCallView.Stale -> {
                v.setTextViewText(R.id.widget_value, context.getString(R.string.widget_open_app))
                v.setTextViewText(R.id.widget_detail, "")
            }
        }
        return v
    }
}

object TakeRenderer : WidgetRenderer {
    override fun build(context: Context, snapshot: WidgetSnapshot, now: Long): RemoteViews {
        val v = RemoteViews(context.packageName, R.layout.widget_take)
        v.setOnClickPendingIntent(R.id.widget_root, openApp(context))
        // The icon is a vector with its own colour: tint it to read on the accent background in both themes.
        v.setInt(R.id.widget_icon, "setColorFilter", context.getColor(R.color.dozor_widget_on_accent))
        val incident = snapshot.incident
        val text = when {
            !WidgetLogic.signedIn(snapshot) -> context.getString(R.string.widget_sign_in)
            incident == null -> context.getString(R.string.widget_no_incidents)
            incident.untakenCount > 0 -> context.getString(R.string.widget_take, incident.untakenCount)
            else -> context.getString(R.string.widget_all_taken)
        }
        v.setTextViewText(R.id.widget_label, text)
        return v
    }
}

abstract class DozorWidgetProvider(private val renderer: WidgetRenderer) : AppWidgetProvider() {
    override fun onUpdate(context: Context, appWidgetManager: AppWidgetManager, appWidgetIds: IntArray) {
        val snapshot = WidgetStore.read(SharedWidgetPrefs(context))
        appWidgetManager.updateAppWidget(appWidgetIds, renderer.build(context, snapshot, System.currentTimeMillis()))
    }
}

class StatusWidgetProvider : DozorWidgetProvider(StatusRenderer)
class OnCallWidgetProvider : DozorWidgetProvider(OnCallRenderer)
class TakeWidgetProvider : DozorWidgetProvider(TakeRenderer)

/** Redraws every placed widget from the stored data. A no-op when none is placed (or the receivers are not in the manifest yet). */
object DozorWidgets {
    private val providers: List<Pair<Class<out AppWidgetProvider>, WidgetRenderer>> = listOf(
        StatusWidgetProvider::class.java to StatusRenderer,
        OnCallWidgetProvider::class.java to OnCallRenderer,
        TakeWidgetProvider::class.java to TakeRenderer,
    )

    fun updateAll(context: Context) {
        val app = context.applicationContext
        val manager = AppWidgetManager.getInstance(app)
        val snapshot = WidgetStore.read(SharedWidgetPrefs(app))
        val now = System.currentTimeMillis()
        for ((cls, renderer) in providers) {
            val ids = manager.getAppWidgetIds(ComponentName(app, cls))
            if (ids.isEmpty()) continue
            manager.updateAppWidget(ids, renderer.build(app, snapshot, now))
        }
    }
}
