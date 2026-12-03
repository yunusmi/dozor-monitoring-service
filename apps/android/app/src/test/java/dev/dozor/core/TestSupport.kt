package dev.dozor.core

import dev.dozor.core.api.HttpRequest
import dev.dozor.core.api.HttpResponse
import dev.dozor.core.api.HttpTransport

/** Scripted transport: the handler sees each request and answers (or throws a TransportException). */
class FakeTransport(private val handler: (HttpRequest) -> HttpResponse) : HttpTransport {
    val requests = ArrayList<HttpRequest>()

    override suspend fun execute(request: HttpRequest): HttpResponse {
        requests += request
        return handler(request)
    }
}

fun reply(status: Int, body: String = "", headers: Map<String, String> = emptyMap()) = HttpResponse(status, headers, body)

const val SESSION_JSON =
    """{"user":{"id":"u-1","email":"a@b.test","name":null,"locale":"ru","timezone":"Europe/Moscow","extra":1},""" +
        """"tokens":{"access_token":"acc-1","refresh_token":"ref-1","expires_in":900}}"""
