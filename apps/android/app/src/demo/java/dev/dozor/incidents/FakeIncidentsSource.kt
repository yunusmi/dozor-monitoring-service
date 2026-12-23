package dev.dozor.incidents

import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import dev.dozor.incidents.queue.QueuedAction
import dev.dozor.services.ChartWindow
import dev.dozor.services.DemoResults
import dev.dozor.services.ResultBucket
import kotlinx.coroutines.delay

/**
 * In-memory incidents for the `demo` flavor and the unit tests: no network, deterministic. Four incidents (a critical
 * one with an escalation timer, a warning, one taken by the demo user, a resolved one). Actions change them, and an
 * action sent twice with the same Idempotency-Key is applied once, like the real server.
 */
class FakeIncidentsSource(
    private val clock: () -> Long,
    private val latencyMillis: Long = 0,
    /** The demo user's id (FakeAuthSource gives the first account `u-1`). */
    private val meId: String = "u-1",
) : IncidentsSource {

    private val incidents = LinkedHashMap<String, Incident>()
    private val timelines = HashMap<String, MutableList<TimelineEntry>>()
    private val appliedKeys = HashSet<String>()
    private var entryCounter = 0

    /** Every action that reached the "server", in order (after de-duplication): lets tests assert on order and keys. */
    val applied = ArrayList<QueuedAction>()

    /** Every call, including repeats of an idempotency key. */
    val received = ArrayList<QueuedAction>()

    /** Test hook: while true every call fails like a lost connection. */
    @Volatile
    var offline = false

    /** Test hook: when set, the next call fails with it (once). */
    @Volatile
    var failNextWith: ApiException? = null

    /** Test hook: the answer is lost AFTER the action was applied (the request reached the server, the response did not). */
    @Volatile
    var dropNextAnswer = false

    init {
        val now = clock()
        // T-398: each one names its root check (the sparkline of D4); the check ids are those of FakeServicesSource.
        add(Incident("inc-147", 147, Severity.CRITICAL, IncidentStatus.TRIGGERED, "gateway: /push-api/health \u2192 503", now - 14 * 60_000, null, null, null, false, now + 252_000, envId = ENV, rootCheckId = "chk-gw-push"))
        add(Incident("inc-146", 146, Severity.WARNING, IncidentStatus.TRIGGERED, "SSL auth.padelapp.club \u2014 9 \u0434\u043d\u0435\u0439", now - 9 * 3_600_000, null, null, null, false, null, envId = ENV, rootCheckId = "chk-auth-health"))
        add(Incident("inc-145", 145, Severity.CRITICAL, IncidentStatus.ACKNOWLEDGED, "queue: backlog 12k", now - 3_600_000, now - 3_000_000, meId, null, false, null, envId = ENV, rootCheckId = "chk-rabbit"))
        add(Incident("inc-144", 144, Severity.WARNING, IncidentStatus.RESOLVED, "mailer: timeout 5000 ms", now - 30 * 3_600_000, null, null, now - 29 * 3_600_000, false, null, envId = ENV, rootCheckId = "chk-mailer-health"))
    }

    /** T-398: every status-page update that reached the "server" (after de-duplication by key): incident, state, message. */
    val statusUpdates: MutableList<Triple<String, String, String>> = java.util.Collections.synchronizedList(ArrayList())

    /**
     * T-398: `POST /incidents/{id}/status-page`. The same key is applied once (a retry after a lost answer), a resolved incident is 409
     * (as the web offers none for it), and the update shows in the timeline.
     */
    override suspend fun statusPage(incidentId: String, body: StatusPageBody, idempotencyKey: String, org: String?) {
        enter()
        val incident = incidents[incidentId] ?: throw ApiException(ApiErrorCode.NOT_FOUND, 404)
        if (StatusPageState.entries.none { it.wire == body.state } || body.message.isBlank() || body.message.length > StatusPageRules.MAX_MESSAGE) {
            throw ApiException(ApiErrorCode.VALIDATION_FAILED, 400)
        }
        if (idempotencyKey !in appliedKeys && !incident.isOpen) throw ApiException(ApiErrorCode.INVALID_STATE, 409)
        if (appliedKeys.add(idempotencyKey)) {
            statusUpdates += Triple(incidentId, body.state, body.message)
            timelines.getValue(incidentId) += entry(TimelineKind.STATUS_PAGE, clock(), meId)
        }
        if (dropNextAnswer) {
            dropNextAnswer = false
            throw ApiException(ApiErrorCode.TIMEOUT)
        }
    }

    /**
     * T-398: the minutes of a root check. The check of an open incident fails from the incident's start (the mockup's red tail); a
     * resolved incident's check failed until its resolution.
     */
    override suspend fun results(checkId: String, envId: String?, window: ChartWindow): List<ResultBucket> {
        enter()
        val incident = incidents.values.firstOrNull { it.rootCheckId == checkId }
        val start = incident?.startedAtMillis
        val failingSince = when {
            incident == null || start == null -> null
            incident.isOpen -> start
            else -> start.takeIf { it < window.endMillis }
        }
        return DemoResults.buckets(checkId, window, baseMs = 90, failingSince = failingSince)
    }

    private companion object {
        const val ENV = "env-prod"
    }

    private fun add(i: Incident) {
        incidents[i.id] = i
        val t = ArrayList<TimelineEntry>()
        t += entry(TimelineKind.OPENED, i.startedAtMillis, null)
        t += entry(TimelineKind.NOTIFIED, i.startedAtMillis?.plus(60_000), null)
        if (i.ackedAtMillis != null) t += entry(TimelineKind.ACKED, i.ackedAtMillis, i.ackedBy)
        if (i.resolvedAtMillis != null) t += entry(TimelineKind.RESOLVED, i.resolvedAtMillis, null)
        timelines[i.id] = t
    }

    private fun entry(kind: TimelineKind, at: Long?, actor: String?, note: String? = null): TimelineEntry {
        entryCounter += 1
        return TimelineEntry("ev-$entryCounter", at, kind, actor, note)
    }

    private suspend fun enter() {
        if (latencyMillis > 0) delay(latencyMillis)
        if (offline) throw ApiException(ApiErrorCode.NETWORK)
        failNextWith?.let {
            failNextWith = null
            throw it
        }
    }

    override suspend fun list(filter: IncidentFilter, userId: String, cursor: String?): IncidentPage {
        enter()
        val all = HttpIncidentsSource.sortNewestFirst(incidents.values.toList())
        val items = when (filter) {
            IncidentFilter.OPEN -> all.filter { it.isOpen }
            IncidentFilter.MINE -> all.filter { it.ackedBy == userId }
            IncidentFilter.ALL -> all
        }
        return IncidentPage(items, null)
    }

    /** The demo has one company: [org] changes nothing here. */
    override suspend fun get(id: String, org: String?): IncidentDetail {
        enter()
        val incident = incidents[id] ?: throw ApiException(ApiErrorCode.NOT_FOUND, 404)
        return IncidentDetail(incident, timelines[id].orEmpty().toList(), alertCount = 1)
    }

    override suspend fun send(action: QueuedAction) {
        enter()
        received += action
        val incident = incidents[action.incidentId] ?: throw ApiException(ApiErrorCode.NOT_FOUND, 404)
        if (appliedKeys.add(action.key)) {
            apply(incident, action)
            applied += action
        }
        if (dropNextAnswer) {
            dropNextAnswer = false
            throw ApiException(ApiErrorCode.TIMEOUT)
        }
    }

    private fun apply(incident: Incident, action: QueuedAction) {
        val now = clock()
        val timeline = timelines.getValue(incident.id)
        when (action.kind) {
            IncidentAction.ACK -> {
                if (incident.status != IncidentStatus.TRIGGERED) throw ApiException(ApiErrorCode.INVALID_STATE, 409)
                incidents[incident.id] = incident.copy(status = IncidentStatus.ACKNOWLEDGED, ackedAtMillis = now, ackedBy = meId, escalateAtMillis = null)
                timeline += entry(TimelineKind.ACKED, now, meId)
            }
            IncidentAction.ESCALATE -> {
                // Q-40: allowed on a taken incident, too; only a resolved one refuses.
                if (!incident.isOpen) throw ApiException(ApiErrorCode.INVALID_STATE, 409)
                // T-232: a level that is not the current one is a stale request: 200, nothing changes.
                val seen = action.expectLevel
                if (seen == null || seen == incident.escalationLevel) {
                    incidents[incident.id] = incident.copy(escalated = true, escalationLevel = incident.escalationLevel + 1)
                    timeline += entry(TimelineKind.ESCALATED, now, meId)
                }
            }
            IncidentAction.SNOOZE -> if (!incident.isOpen) throw ApiException(ApiErrorCode.INVALID_STATE, 409)
            IncidentAction.NOTE -> timeline += entry(TimelineKind.NOTE, now, meId, action.text)
            IncidentAction.RESOLVE -> {
                if (!incident.isOpen) throw ApiException(ApiErrorCode.INVALID_STATE, 409)
                incidents[incident.id] = incident.copy(status = IncidentStatus.RESOLVED, resolvedAtMillis = now, escalateAtMillis = null)
                timeline += entry(TimelineKind.RESOLVED, now, meId)
            }
        }
    }
}
