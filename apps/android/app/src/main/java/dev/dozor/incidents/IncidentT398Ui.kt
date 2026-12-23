package dev.dozor.incidents

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.addPathNodes
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.dozor.R
import dev.dozor.core.design.Dozor
import dev.dozor.core.design.DozorSpacing
import dev.dozor.services.BarChart
import dev.dozor.services.BarKind
import dev.dozor.services.ChartBars
import java.util.Locale

/**
 * T-398 texts of D4 (status-page update, sparkline). They live here, not in `res/values*`, because the string resources belong to
 * another task; Russian is the default and English is used when the app's `lang_code` resource says "en" (the same choice Android
 * makes for `values-en`). The wording follows the web incident screen (`features/incidents/messages.ts`).
 */
data class IncidentT398Texts(
    val sheetItem: String,
    val sheetHint: String,
    val sheetOffline: String,
    val title: String,
    val lead: String,
    val stateLabel: String,
    val investigating: String,
    val identified: String,
    val monitoring: String,
    val resolved: String,
    val messageLabel: String,
    val submit: String,
    val empty: String,
    val tooLong: String,
    val forbidden: String,
    val published: String,
    /** %1$s: the reason. */
    val refused: String,
    val unknown: String,
    val retryHint: String,
    val sparkOpen: String,
    val sparkResolved: String,
    /** Screen reader: %1$d minutes, %2$d with failures. */
    val sparkDescription: String,
) {
    fun stateLabel(s: StatusPageState): String = when (s) {
        StatusPageState.INVESTIGATING -> investigating
        StatusPageState.IDENTIFIED -> identified
        StatusPageState.MONITORING -> monitoring
        StatusPageState.RESOLVED -> resolved
    }

    companion object {
        val RU = IncidentT398Texts(
            sheetItem = "Обновить статус-страницу",
            sheetHint = "Сообщение увидят посетители публичной статус-страницы",
            sheetOffline = "Нужна связь: обновление статус-страницы не ставится в очередь",
            title = "Обновить статус-страницу",
            lead = "Сообщение увидят посетители публичной статус-страницы.",
            stateLabel = "Состояние",
            investigating = "Расследуем",
            identified = "Причина найдена",
            monitoring = "Наблюдаем",
            resolved = "Решено",
            messageLabel = "Сообщение для пользователей",
            submit = "Опубликовать",
            empty = "Введите сообщение",
            tooLong = "Слишком длинное сообщение: до 4000 символов",
            forbidden = "В тексте есть недопустимые символы",
            published = "Статус-страница обновлена",
            refused = "Не опубликовано: %1\$s",
            unknown = "Сервер не ответил. Обновление могло уже появиться на странице; повторная отправка того же текста не опубликует его дважды.",
            retryHint = "Текст сохранён, его можно отправить ещё раз.",
            sparkOpen = "Ответ проверки, последние 30 мин",
            sparkResolved = "Ответ проверки, 30 мин до решения",
            sparkDescription = "Ответ проверки по минутам: %1\$d минут, со сбоями %2\$d",
        )
        val EN = IncidentT398Texts(
            sheetItem = "Update the status page",
            sheetHint = "Visitors of the public status page will see the message",
            sheetOffline = "Needs a connection: status page updates are not queued",
            title = "Update the status page",
            lead = "Visitors of the public status page will see the message.",
            stateLabel = "State",
            investigating = "Investigating",
            identified = "Cause found",
            monitoring = "Monitoring",
            resolved = "Resolved",
            messageLabel = "Message for users",
            submit = "Publish",
            empty = "Enter the message",
            tooLong = "The message is too long: up to 4000 characters",
            forbidden = "The text has characters that are not allowed",
            published = "Status page updated",
            refused = "Not published: %1\$s",
            unknown = "The server did not answer. The update may already be on the page; sending the same text again will not publish it twice.",
            retryHint = "The text is kept and can be sent again.",
            sparkOpen = "Check response, last 30 min",
            sparkResolved = "Check response, 30 min before resolution",
            sparkDescription = "Check response by minute: %1\$d minutes, %2\$d with failures",
        )

        fun of(lang: String): IncidentT398Texts = if (lang == "en") EN else RU
    }
}

@Composable
internal fun incidentT398Texts(): IncidentT398Texts = IncidentT398Texts.of(stringResource(R.string.lang_code))

/** Phosphor 2.1 `broadcast` (regular), the path of the local `@phosphor-icons/react` 2.1.10 package; no drawable file is needed. */
internal val PhBroadcast: ImageVector by lazy {
    ImageVector.Builder("ph_broadcast", 24.dp, 24.dp, 256f, 256f)
        .addPath(
            pathData = addPathNodes(
                "M128,88a40,40,0,1,0,40,40A40,40,0,0,0,128,88Zm0,64a24,24,0,1,1,24-24A24,24,0,0,1,128,152Zm73.71,7.14a80,80,0,0,1-14.08," +
                    "22.2,8,8,0,0,1-11.92-10.67,63.95,63.95,0,0,0,0-85.33,8,8,0,1,1,11.92-10.67,80.08,80.08,0,0,1,14.08,84.47ZM69,103.09a64," +
                    "64,0,0,0,11.26,67.58,8,8,0,0,1-11.92,10.67,79.93,79.93,0,0,1,0-106.67A8,8,0,1,1,80.29,85.34,63.77,63.77,0,0,0,69,103.09Z" +
                    "M248,128a119.58,119.58,0,0,1-34.29,84,8,8,0,1,1-11.42-11.2,103.9,103.9,0,0,0,0-145.56A8,8,0,1,1,213.71,44,119.58,119.58," +
                    "0,0,1,248,128ZM53.71,200.78A8,8,0,1,1,42.29,212a119.87,119.87,0,0,1,0-168,8,8,0,1,1,11.42,11.2,103.9,103.9,0,0,0,0,145.56Z",
            ),
            fill = SolidColor(Color.Black),
        )
        .build()
}

/**
 * B2 "Ответ /health, последние 30 мин": one bar per minute of the root check (average latency; a minute with a failure full height in
 * the accent; a minute without results a stub). Not shown for a manual incident, without data, or before the first answer.
 */
@Composable
internal fun SparklineCard(spark: SparkState, resolved: Boolean) {
    val c = Dozor.colors
    val t = incidentT398Texts()
    val bars = ChartBars.bars(spark.buckets, spark.window, ChartBars::minuteLatency, failFull = true)
    if (bars.all { it.kind == BarKind.NONE }) return
    val failing = bars.count { it.kind == BarKind.FAIL }
    Column(
        Modifier.fillMaxWidth().background(c.surface, Dozor.shapes.md).padding(DozorSpacing.s4),
        verticalArrangement = Arrangement.spacedBy(DozorSpacing.s3),
    ) {
        Text(if (resolved) t.sparkResolved else t.sparkOpen, style = Dozor.type.caption.copy(fontSize = 11.sp), color = c.textMuted)
        BarChart(bars, 56.dp, String.format(Locale.ROOT, t.sparkDescription, bars.size, failing))
    }
}
