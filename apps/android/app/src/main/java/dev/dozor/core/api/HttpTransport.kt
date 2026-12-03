package dev.dozor.core.api

import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.Call
import okhttp3.Callback
import okhttp3.ConnectionSpec
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import java.io.IOException
import java.io.InterruptedIOException
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

class HttpRequest(
    val method: String,
    val url: String,
    val headers: Map<String, String> = emptyMap(),
    val body: String? = null,
) {
    /** Never prints headers or body: they hold tokens and passwords. */
    override fun toString(): String = "HttpRequest($method)"
}

/** Header names are lower-cased. */
class HttpResponse(val status: Int, val headers: Map<String, String>, val body: String) {
    override fun toString(): String = "HttpResponse($status)"
}

class TransportException(val kind: Kind, cause: Throwable? = null) : Exception("transport: ${kind.name}", cause) {
    enum class Kind { TIMEOUT, NETWORK, TOO_LARGE }
}

/** The one place the app touches the network; a fake replaces it in tests. */
interface HttpTransport {
    @Throws(TransportException::class)
    suspend fun execute(request: HttpRequest): HttpResponse
}

class OkHttpTransport(
    private val client: OkHttpClient,
    private val maxResponseBytes: Long = DEFAULT_MAX_RESPONSE_BYTES,
) : HttpTransport {

    override suspend fun execute(request: HttpRequest): HttpResponse =
        suspendCancellableCoroutine { cont ->
            val builder = Request.Builder().url(request.url)
            request.headers.forEach { (name, value) -> builder.header(name, value) }
            val method = request.method.uppercase()
            val body: RequestBody? = when {
                request.body != null -> request.body.toRequestBody(JSON)
                method == "POST" || method == "PUT" || method == "PATCH" -> ByteArray(0).toRequestBody(null)
                else -> null
            }
            builder.method(method, body)
            val call = client.newCall(builder.build())
            cont.invokeOnCancellation { call.cancel() }
            call.enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) {
                    if (cont.isActive) cont.resumeWithException(classify(e))
                }

                override fun onResponse(call: Call, response: Response) {
                    response.use { r ->
                        try {
                            val read = readBounded(r)
                            if (cont.isActive) cont.resume(read)
                        } catch (e: TransportException) {
                            if (cont.isActive) cont.resumeWithException(e)
                        } catch (e: IOException) {
                            if (cont.isActive) cont.resumeWithException(classify(e))
                        }
                    }
                }
            })
        }

    /** Reads at most [maxResponseBytes]; a longer body (declared or actual) aborts with TOO_LARGE, never buffered whole. */
    private fun readBounded(response: Response): HttpResponse {
        val body = response.body
        val declared = body.contentLength()
        if (declared > maxResponseBytes) throw TransportException(TransportException.Kind.TOO_LARGE)
        val source = body.source()
        source.request(maxResponseBytes + 1)
        if (source.buffer.size > maxResponseBytes) throw TransportException(TransportException.Kind.TOO_LARGE)
        val text = source.readUtf8()
        val headers = HashMap<String, String>()
        for (name in response.headers.names()) {
            headers[name.lowercase()] = response.header(name).orEmpty()
        }
        return HttpResponse(response.code, headers, text)
    }

    private fun classify(e: IOException): TransportException =
        if (e is InterruptedIOException) TransportException(TransportException.Kind.TIMEOUT, e)
        else TransportException(TransportException.Kind.NETWORK, e)

    companion object {
        /** 1 MiB: every API answer of the app is far smaller; a bigger one is a bug or an attack. */
        const val DEFAULT_MAX_RESPONSE_BYTES = 1L * 1024 * 1024
        private val JSON = "application/json; charset=utf-8".toMediaType()

        /**
         * Timeouts are bounded on every phase. No redirects are followed (a redirect to cleartext would leak a token).
         * [allowCleartext] is true only for debug builds, whose [ApiConfig] is already restricted to 10.0.2.2.
         */
        fun defaultClient(allowCleartext: Boolean): OkHttpClient =
            OkHttpClient.Builder()
                .connectTimeout(10, TimeUnit.SECONDS)
                .readTimeout(20, TimeUnit.SECONDS)
                .writeTimeout(20, TimeUnit.SECONDS)
                .callTimeout(30, TimeUnit.SECONDS)
                .followRedirects(false)
                .followSslRedirects(false)
                .connectionSpecs(
                    if (allowCleartext) listOf(ConnectionSpec.MODERN_TLS, ConnectionSpec.CLEARTEXT)
                    else listOf(ConnectionSpec.MODERN_TLS),
                )
                .build()
    }
}
