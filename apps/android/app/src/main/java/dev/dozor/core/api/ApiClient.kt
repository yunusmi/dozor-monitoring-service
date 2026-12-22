package dev.dozor.core.api

import dev.dozor.core.company.CompanyRoutes
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.DeserializationStrategy
import kotlinx.serialization.SerializationException
import kotlinx.serialization.SerializationStrategy
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import java.util.UUID

/**
 * Typed JSON client over [HttpTransport].
 *  - errors: every failure is an [ApiException] with a code (see [ErrorMapper]); nothing else escapes except cancellation;
 *  - mutations (POST, PUT, PATCH, DELETE) carry an `Idempotency-Key`, the same one across the single automatic re-send
 *    after a refreshed token, and across user retries when the caller passes the key back;
 *  - a 401 on an authenticated call asks [onUnauthorized] once (token refresh) and re-sends the request if it says yes;
 *  - the response size is bounded by the transport; timeouts live in the OkHttp client.
 * Never logs: bodies and headers hold passwords and tokens.
 */
class ApiClient(
    private val config: () -> ApiConfig,
    private val transport: HttpTransport,
    private val json: Json = ApiJson.instance,
    private val clientHeader: String = "android",
    private val language: () -> String = { "ru" },
    private val newIdempotencyKey: () -> String = { UUID.randomUUID().toString() },
    private val accessToken: suspend () -> String? = { null },
    /** Called with the token that was rejected; true means "the session now has a newer token, re-send". */
    private val onUnauthorized: suspend (rejectedToken: String?) -> Boolean = { false },
    /** Config for an explicit region (a sign-out revoke goes to the region of the session that is ending, not to the picker's). */
    private val regionConfig: (Region) -> ApiConfig = { ApiConfig.forRegion(it) },
    /**
     * The company of the session (its id) for `X-Dozor-Org`, read once when a request starts (the re-send after a refresh keeps it).
     * It goes on company routes only ([CompanyRoutes.carriesHeader]); a company route while it answers null is refused before anything
     * is sent, with the code the server would answer (`validation_failed` on the header), so no session request goes out unnamed.
     * Null (the default): this client never names a company. That is the client of an alert's action token, whose company the server
     * takes from the token itself, and of account calls only (device registration).
     */
    private val company: (() -> String?)? = null,
) {

    /**
     * The same client for one fixed company: an action queued in company A is still sent to A after the person switched to B
     * (its incident belongs to A; under B the server would answer "not found" and the action would be lost).
     */
    fun forCompany(companyId: String): ApiClient = ApiClient(
        config, transport, json, clientHeader, language, newIdempotencyKey, accessToken, onUnauthorized, regionConfig,
        company = { companyId },
    )

    suspend fun <T> get(
        path: String,
        response: DeserializationStrategy<T>,
        query: Map<String, String> = emptyMap(),
        authenticated: Boolean = true,
    ): T = decode(send("GET", path, null, query, authenticated, null), response)

    suspend fun <B, T> post(
        path: String,
        body: B,
        bodySerializer: SerializationStrategy<B>,
        response: DeserializationStrategy<T>,
        authenticated: Boolean = true,
        idempotencyKey: String? = null,
    ): T = decode(
        send("POST", path, json.encodeToString(bodySerializer, body), emptyMap(), authenticated, idempotencyKey),
        response,
    )

    /** PATCH with a JSON body and a JSON answer (`PATCH /me`). */
    suspend fun <B, T> patch(
        path: String,
        body: B,
        bodySerializer: SerializationStrategy<B>,
        response: DeserializationStrategy<T>,
        idempotencyKey: String? = null,
    ): T = decode(send("PATCH", path, json.encodeToString(bodySerializer, body), emptyMap(), true, idempotencyKey), response)

    /** PUT with a JSON body and a JSON answer (`PUT /me/notification-rules`: the whole document is replaced). */
    suspend fun <B, T> put(
        path: String,
        body: B,
        bodySerializer: SerializationStrategy<B>,
        response: DeserializationStrategy<T>,
        idempotencyKey: String? = null,
    ): T = decode(send("PUT", path, json.encodeToString(bodySerializer, body), emptyMap(), true, idempotencyKey), response)

    /** POST without a body, JSON answer. */
    suspend fun <T> postEmpty(
        path: String,
        response: DeserializationStrategy<T>,
        authenticated: Boolean = true,
        idempotencyKey: String? = null,
    ): T = decode(send("POST", path, null, emptyMap(), authenticated, idempotencyKey), response)

    /** POST whose answer is a free-form JSON value (a union such as the login answer). */
    suspend fun <B> postForJson(
        path: String,
        body: B,
        bodySerializer: SerializationStrategy<B>,
        authenticated: Boolean = false,
        idempotencyKey: String? = null,
    ): JsonObject {
        val answer = send("POST", path, json.encodeToString(bodySerializer, body), emptyMap(), authenticated, idempotencyKey)
        return try {
            json.parseToJsonElement(answer.body).asObject()
        } catch (e: SerializationException) {
            throw ApiException(ApiErrorCode.MALFORMED_RESPONSE, answer.status, cause = e)
        } catch (e: IllegalArgumentException) {
            throw ApiException(ApiErrorCode.MALFORMED_RESPONSE, answer.status, cause = e)
        }
    }

    /** POST, answer ignored (204 or a body we do not need). [region] overrides the session's region for this call. */
    suspend fun <B> postUnit(
        path: String,
        body: B,
        bodySerializer: SerializationStrategy<B>,
        authenticated: Boolean = true,
        idempotencyKey: String? = null,
        region: Region? = null,
    ) {
        send("POST", path, json.encodeToString(bodySerializer, body), emptyMap(), authenticated, idempotencyKey, region)
    }

    /** POST without a body, answer ignored: a 2xx is success whatever the body holds (an undecodable answer must not look like a failure). */
    suspend fun postEmptyUnit(
        path: String,
        authenticated: Boolean = true,
        idempotencyKey: String? = null,
    ) {
        send("POST", path, null, emptyMap(), authenticated, idempotencyKey)
    }

    fun <T> decodeElement(element: JsonElement, strategy: DeserializationStrategy<T>): T =
        try {
            json.decodeFromJsonElement(strategy, element)
        } catch (e: SerializationException) {
            throw ApiException(ApiErrorCode.MALFORMED_RESPONSE, cause = e)
        } catch (e: IllegalArgumentException) {
            throw ApiException(ApiErrorCode.MALFORMED_RESPONSE, cause = e)
        }

    private fun JsonElement.asObject(): JsonObject =
        this as? JsonObject ?: throw IllegalArgumentException("not an object")

    private fun <T> decode(answer: HttpResponse, strategy: DeserializationStrategy<T>): T =
        try {
            json.decodeFromString(strategy, answer.body)
        } catch (e: SerializationException) {
            throw ApiException(ApiErrorCode.MALFORMED_RESPONSE, answer.status, cause = e)
        } catch (e: IllegalArgumentException) {
            throw ApiException(ApiErrorCode.MALFORMED_RESPONSE, answer.status, cause = e)
        }

    private suspend fun send(
        method: String,
        path: String,
        body: String?,
        query: Map<String, String>,
        authenticated: Boolean,
        idempotencyKey: String?,
        region: Region? = null,
    ): HttpResponse {
        val url = try {
            (if (region != null) regionConfig(region) else config()).url(path, query)
        } catch (e: IllegalArgumentException) {
            throw ApiException(ApiErrorCode.UNKNOWN, cause = e)
        }
        val org = companyFor(path)
        val mutation = method != "GET"
        val key = if (mutation) idempotencyKey ?: newIdempotencyKey() else null

        var token = if (authenticated) accessToken() else null
        var refreshed = false
        while (true) {
            val answer = execute(HttpRequest(method, url, headers(token, key, body != null, org), body))
            if (answer.status in 200..299) return answer
            if (answer.status == 401 && authenticated && !refreshed) {
                refreshed = true
                if (onUnauthorized(token)) {
                    token = accessToken()
                    continue
                }
            }
            throw ErrorMapper.map(answer.status, answer.body, answer.headers["retry-after"], answer.headers[ATTEMPTS_LEFT_HEADER])
        }
    }

    private suspend fun execute(request: HttpRequest): HttpResponse =
        try {
            transport.execute(request)
        } catch (e: CancellationException) {
            throw e
        } catch (e: TransportException) {
            val code = when (e.kind) {
                TransportException.Kind.TIMEOUT -> ApiErrorCode.TIMEOUT
                TransportException.Kind.TOO_LARGE -> ApiErrorCode.RESPONSE_TOO_LARGE
                TransportException.Kind.NETWORK -> ApiErrorCode.NETWORK
            }
            throw ApiException(code, cause = e)
        }

    /** `X-Dozor-Org` of a request to [path]: the company on a company route, null elsewhere; a company route without one is refused. */
    private fun companyFor(path: String): String? {
        val provider = company ?: return null
        if (!CompanyRoutes.carriesHeader(path)) return null
        val id = provider()
        if (id == null || !SAFE_COMPANY_ID.matches(id)) {
            throw ApiException(ApiErrorCode.VALIDATION_FAILED, field = "header.${CompanyRoutes.HEADER}")
        }
        return id
    }

    private fun headers(token: String?, key: String?, hasBody: Boolean, org: String?): Map<String, String> {
        val h = LinkedHashMap<String, String>()
        h["Accept"] = "application/json"
        h["Accept-Language"] = language()
        h["X-Dozor-Client"] = clientHeader
        if (hasBody) h["Content-Type"] = "application/json; charset=utf-8"
        if (token != null) h["Authorization"] = "Bearer $token"
        if (key != null) h["Idempotency-Key"] = key
        if (org != null) h[CompanyRoutes.HEADER] = org
        return h
    }

    private companion object {
        val SAFE_COMPANY_ID = Regex("^[A-Za-z0-9-]{1,64}$")
    }
}
