package dev.dozor.oncall

import dev.dozor.core.api.ApiClient
import dev.dozor.core.api.ApiPaths
import kotlinx.serialization.builtins.ListSerializer

/**
 * The on-call API as the app sees it. Implementations: [HttpOnCallSource] and, in the `demo` flavor only,
 * `FakeOnCallSource`. Every failure is an [dev.dozor.core.api.ApiException].
 */
interface OnCallSource {
    /** `GET /schedules`. */
    suspend fun schedules(): List<Schedule>

    /** `GET /schedules/{id}/timeline` for the range: all layers, segments as shifts, oldest first. */
    suspend fun timeline(scheduleId: String, fromMillis: Long, toMillis: Long): List<Shift>

    /** `POST /schedules/{id}/swap-requests`. A 2xx is success whatever the body holds. */
    suspend fun requestSwap(scheduleId: String, toUserId: String, startMillis: Long, endMillis: Long)

    /** Display names by user id. The contracts have no directory without a company reference, see [HttpOnCallSource]. */
    suspend fun names(): Map<String, String>
}

class HttpOnCallSource(private val api: ApiClient) : OnCallSource {

    override suspend fun schedules(): List<Schedule> =
        api.get(ApiPaths.SCHEDULES, ListSerializer(ApiSchedule.serializer())).map { it.toDomain() }

    override suspend fun timeline(scheduleId: String, fromMillis: Long, toMillis: Long): List<Shift> =
        api.get(
            ApiPaths.schedule(scheduleId, "/timeline"),
            ApiTimeline.serializer(),
            mapOf("from" to OnCallTime.iso(fromMillis), "to" to OnCallTime.iso(toMillis)),
        ).toShifts()

    override suspend fun requestSwap(scheduleId: String, toUserId: String, startMillis: Long, endMillis: Long) {
        api.postUnit(
            ApiPaths.schedule(scheduleId, "/swap-requests"),
            SwapBody(toUserId, OnCallTime.iso(startMillis), OnCallTime.iso(endMillis)),
            SwapBody.serializer(),
        )
    }

    /**
     * ASSUMPTION: names are listed by `GET /orgs/{org}/members`, but the app does not know the company reference yet (the
     * session answer carries none), so there is no directory call. People other than the viewer show as "member" with a short
     * id until the session carries the company; the screens already take a name map.
     */
    override suspend fun names(): Map<String, String> = emptyMap()
}
