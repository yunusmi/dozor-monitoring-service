package dev.dozor.core

import dev.dozor.core.api.HttpRequest
import dev.dozor.core.api.OkHttpTransport
import dev.dozor.core.api.TransportException
import kotlinx.coroutines.runBlocking
import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import okio.BufferedSource
import org.junit.Assert.assertEquals
import org.junit.Assert.fail
import org.junit.Ignore
import org.junit.Test
import java.io.IOException
import java.io.InterruptedIOException

/**
 * No network and no MockWebServer: an interceptor answers instead of the socket, so the real transport code runs.
 *
 * Ignored for now (T-110 review): this file was never compiled or run. It builds OkHttp 5 `Response`/`ResponseBody` objects and
 * implements `ResponseBody.source()` with okio inside a plain JVM unit test, and it is not known that this works with the
 * OkHttp 5.1 artifact split (okhttp / okhttp-jvm) and the Android unit-test classpath. The proper home is `androidTest`
 * (an instrumented test), which needs the AndroidX test dependencies; that is a new dependency, so it waits for the owner's
 * decision. To try it on the Mac: remove the annotation, run `./gradlew :app:testLiveDebugUnitTest`; if it passes, keep it.
 */
@Ignore("never compiled or run; may not work on the plain JVM unit-test classpath with OkHttp 5, see the class comment")
class OkHttpTransportTest {
    private val json = "application/json".toMediaType()

    private fun transport(max: Long, answer: (Interceptor.Chain) -> Response) = OkHttpTransport(
        OkHttpClient.Builder().addInterceptor(Interceptor { answer(it) }).build(),
        max,
    )

    private fun ok(chain: Interceptor.Chain, body: ResponseBody, code: Int = 200) = Response.Builder()
        .request(chain.request()).protocol(Protocol.HTTP_1_1).code(code).message("m").body(body).build()

    private fun get() = HttpRequest("GET", "https://x.test/p")

    private fun tooLarge(t: OkHttpTransport) {
        try {
            runBlocking { t.execute(get()) }
            fail("expected TOO_LARGE")
        } catch (e: TransportException) {
            assertEquals(TransportException.Kind.TOO_LARGE, e.kind)
        }
    }

    @Test
    fun aBodyAtTheCapIsRead() = runBlocking {
        val t = transport(10) { ok(it, "0123456789".toResponseBody(json)) }
        assertEquals("0123456789", t.execute(get()).body)
    }

    @Test
    fun aDeclaredLengthOverTheCapIsRefused() {
        tooLarge(transport(10) { ok(it, "0123456789A".toResponseBody(json)) })
    }

    @Test
    fun anUnknownLengthBodyOverTheCapIsRefusedWhileReading() {
        val unknown = object : ResponseBody() {
            override fun contentType() = json
            override fun contentLength() = -1L
            override fun source(): BufferedSource = Buffer().writeUtf8("x".repeat(5000))
        }
        tooLarge(transport(1000) { ok(it, unknown) })
    }

    @Test
    fun statusAndLowerCasedHeadersAreReturnedAndErrorBodiesAreRead() = runBlocking {
        val t = transport(1000) { chain ->
            Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1).code(429).message("m")
                .header("Retry-After", "7").body("{}".toResponseBody(json)).build()
        }
        val r = t.execute(get())
        assertEquals(429, r.status)
        assertEquals("7", r.headers["retry-after"])
    }

    @Test
    fun ioFailuresAreClassifiedAsTimeoutOrNetwork() {
        fun kindOf(e: IOException): TransportException.Kind {
            val t = transport(10) { throw e }
            try {
                runBlocking { t.execute(get()) }
            } catch (x: TransportException) {
                return x.kind
            }
            throw AssertionError("no exception")
        }
        assertEquals(TransportException.Kind.TIMEOUT, kindOf(InterruptedIOException("timeout")))
        assertEquals(TransportException.Kind.NETWORK, kindOf(IOException("reset")))
    }

    @Test
    fun theRequestBodyAndHeadersAreSent() = runBlocking {
        var seenMethod = ""
        var seenHeader: String? = null
        val t = transport(100) { chain ->
            seenMethod = chain.request().method
            seenHeader = chain.request().header("Idempotency-Key")
            ok(chain, "{}".toResponseBody(json))
        }
        t.execute(HttpRequest("POST", "https://x.test/p", mapOf("Idempotency-Key" to "k1"), "{}"))
        assertEquals("POST", seenMethod)
        assertEquals("k1", seenHeader)
    }
}
