package dev.dozor.incidents

import dev.dozor.core.api.ApiClient
import dev.dozor.core.api.ApiErrorCode
import dev.dozor.core.api.ApiException
import dev.dozor.core.api.ApiPaths
import dev.dozor.incidents.queue.QueuedAction
import dev.dozor.services.ChartWindow
import dev.dozor.services.ResultBucket
import dev.dozor.services.ResultsWire
import kotlinx.serialization.json.JsonElement

/**
 * The incidents API as the app sees it. Implementations: [HttpIncidentsSource] (the backend) and, in the `demo` flavor
 * only, `FakeIncidentsSource`. Every failure is an [ApiException].
 */
interface IncidentsSource {
    /** `GET /incidents`. [userId] is the signed-in user (the "mine" filter). */
    suspend fun list(filter: IncidentFilter, userId: String, cursor: String?): IncidentPage

    /**
     * `GET /incidents/{id}`: the incident with its timeline. [org]: the company to read it in (an alert of another company than the
     * chosen one, T-415); null: the chosen company.
     */
    suspend fun get(id: String, org: String? = null): IncidentDetail

    /**
     * Performs one action with the idempotency key of [action]. A 2xx is success whatever the body holds.
     * Throws [ApiException] otherwise.
     */
    suspend fun send(action: QueuedAction)

    /**
     * T-405: the escalation of [action] (kind ESCALATE) like [send], answering the `escalation_level` of the incident the server
     * returned; null when the answer cannot be read. The default (a source that cannot read the answer, the demo fake) sends it and
     * answers null: the 2xx counts as done.
     */
    suspend fun escalate(action: QueuedAction): Int? {
        send(action)
        return null
    }

    /**
     * T-398: `POST /incidents/{id}/status-page` with [body] and [idempotencyKey], in company [org] (null: the current one). A 2xx is
     * success whatever the body holds. The default (a source without the call, the demo fake) refuses locally with `unsupported`
     * (status 0, nothing sent): a write that was not implemented must never look published, nor "maybe published".
     */
    suspend fun statusPage(incidentId: String, body: StatusPageBody, idempotencyKey: String, org: String?) {
        throw ApiException(ApiErrorCode.UNSUPPORTED)
    }

    /**
     * T-398: `GET /checks/{id}/results?env=&from=&to=&step=1m`, the minutes of the incident's root check (its sparkline), oldest first.
     * The default answers none (the sparkline is not shown): a read, nothing fails open.
     */
    suspend fun results(checkId: String, envId: String?, window: ChartWindow): List<ResultBucket> = emptyList()
}

class HttpIncidentsSource(private val api: ApiClient) : IncidentsSource {

    override suspend fun list(filter: IncidentFilter, userId: String, cursor: String?): IncidentPage =
        when (filter) {
            IncidentFilter.OPEN -> {
                // The contract takes one status per query, so "open" is two queries merged, newest first.
                // ASSUMPTION: the first page (100 each) is enough for open incidents; there is no cursor for this view.
                val triggered = page(mapOf("status" to IncidentStatus.TRIGGERED.wire, "limit" to "100"))
                val acked = page(mapOf("status" to IncidentStatus.ACKNOWLEDGED.wire, "limit" to "100"))
                IncidentPage(sortNewestFirst(triggered.items + acked.items), null)
            }
            IncidentFilter.MINE -> page(withCursor(mapOf("assignee" to userId, "limit" to PAGE_SIZE), cursor))
            IncidentFilter.ALL -> page(withCursor(mapOf("limit" to PAGE_SIZE), cursor))
        }

    override suspend fun get(id: String, org: String?): IncidentDetail =
        (org?.let { api.forCompany(it) } ?: api).get(ApiPaths.incident(id), ApiIncidentDetail.serializer()).toDomain()

    override suspend fun send(action: QueuedAction) {
        val path = ApiPaths.incident(action.incidentId, "/" + pathOf(action.kind))
        val key = action.key
        // The company the action was taken in, not the one that is current now (T-394); none recorded: the current one.
        val api = action.org?.let { this.api.forCompany(it) } ?: this.api
        when (action.kind) {
            IncidentAction.ACK -> api.postUnit(path, AckBody(ActionSource.ANDROID.wire), AckBody.serializer(), idempotencyKey = key)
            IncidentAction.ESCALATE -> {
                val level = action.expectLevel
                if (level == null) {
                    api.postEmptyUnit(path, idempotencyKey = key)
                } else {
                    api.postUnit(path, EscalateBody(level), EscalateBody.serializer(), idempotencyKey = key)
                }
            }
            IncidentAction.RESOLVE -> api.postEmptyUnit(path, idempotencyKey = key)
            IncidentAction.SNOOZE -> {
                val minutes = action.minutes
                if (minutes == null || minutes !in 1..MAX_SNOOZE_MINUTES) throw ApiException(ApiErrorCode.VALIDATION_FAILED)
                api.postUnit(path, SnoozeBody(minutes), SnoozeBody.serializer(), idempotencyKey = key)
            }
            IncidentAction.NOTE -> {
                val text = action.text
                if (text.isNullOrBlank() || text.length > MAX_NOTE_LENGTH) throw ApiException(ApiErrorCode.VALIDATION_FAILED)
                api.postUnit(path, NoteBody(text), NoteBody.serializer(), idempotencyKey = key)
            }
        }
    }

    override suspend fun escalate(action: QueuedAction): Int? {
        if (action.kind != IncidentAction.ESCALATE) throw ApiException(ApiErrorCode.VALIDATION_FAILED)
        val path = ApiPaths.incident(action.incidentId, "/" + pathOf(action.kind))
        val api = action.org?.let { this.api.forCompany(it) } ?: this.api
        val level = action.expectLevel
        // The same request as [send]; only the answer (the Incident) is read. A 2xx whose body is not JSON throws a 2xx
        // MALFORMED_RESPONSE, which the caller counts as sent (OfflineQueue.classify).
        val answer = if (level == null) {
            api.postEmpty(path, JsonElement.serializer(), idempotencyKey = action.key)
        } else {
            api.post(path, EscalateBody(level), EscalateBody.serializer(), JsonElement.serializer(), idempotencyKey = action.key)
        }
        return HelpRules.levelOf(answer)
    }

    override suspend fun statusPage(incidentId: String, body: StatusPageBody, idempotencyKey: String, org: String?) {
        val path = try {
            ApiPaths.incident(incidentId, "/status-page")
        } catch (e: IllegalArgumentException) {
            throw ApiException(ApiErrorCode.VALIDATION_FAILED, field = "params.id", cause = e)
        }
        val api = org?.let { this.api.forCompany(it) } ?: this.api
        api.postUnit(path, body, StatusPageBody.serializer(), idempotencyKey = idempotencyKey)
    }

    override suspend fun results(checkId: String, envId: String?, window: ChartWindow): List<ResultBucket> {
        val path = ResultsWire.path(checkId)
        val query = ResultsWire.query(envId, window.step, window.fromMillis, window.toMillis)
        return ResultsWire.decode(api.get(path, JsonElement.serializer(), query))
    }

    private suspend fun page(query: Map<String, String>): IncidentPage {
        val answer = api.get(ApiPaths.INCIDENTS, ApiIncidentPage.serializer(), query)
        return IncidentPage(answer.items.map { it.toDomain() }, answer.nextCursor)
    }

    private fun withCursor(query: Map<String, String>, cursor: String?): Map<String, String> =
        if (cursor.isNullOrEmpty()) query else query + ("cursor" to cursor)

    companion object {
        private const val PAGE_SIZE = "50"
        const val MAX_SNOOZE_MINUTES = 1440
        const val MAX_NOTE_LENGTH = 4000

        /** Path segment of each action (`POST /incidents/{id}/<segment>`); the note's is `notes` (plural), as in the contract. */
        fun pathOf(kind: IncidentAction): String = when (kind) {
            IncidentAction.ACK -> "ack"
            IncidentAction.ESCALATE -> "escalate"
            IncidentAction.SNOOZE -> "snooze"
            IncidentAction.NOTE -> "notes"
            IncidentAction.RESOLVE -> "resolve"
        }

        fun sortNewestFirst(items: List<Incident>): List<Incident> =
            items.sortedWith(compareByDescending<Incident> { it.startedAtMillis ?: Long.MIN_VALUE }.thenByDescending { it.number })
    }
}
