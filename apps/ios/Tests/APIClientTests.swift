import XCTest
@testable import Dozor

/// Transport stub: returns a canned answer and records the requests.
final class StubTransport: HTTPTransport, @unchecked Sendable {
    private let lock: NSLock = NSLock()
    private var recorded: [URLRequest] = []
    var status: Int = 200
    var body: Data = Data()
    var headers: [String: String] = [:]
    var error: Error?

    var requests: [URLRequest] {
        lock.lock(); defer { lock.unlock() }
        return recorded
    }

    private func record(_ request: URLRequest) {
        lock.lock(); defer { lock.unlock() }
        recorded.append(request)
    }

    func send(_ request: URLRequest, maxBytes: Int) async throws -> (Data, HTTPURLResponse) {
        record(request)
        if let error: Error = error { throw error }
        if body.count > maxBytes { throw APIError.responseTooLarge }
        let response: HTTPURLResponse = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)!
        return (body, response)
    }
}

final class APIClientTests: XCTestCase {
    private func client(_ transport: StubTransport, token: String? = nil, insecure: Bool = false) -> APIClient {
        return APIClient(
            baseURL: URL(string: "https://ru.dozor.dev")!,
            transport: transport,
            accessToken: { token },
            makeIdempotencyKey: { "generated-key-0001" },
            allowInsecureHTTP: insecure
        )
    }

    private func json(_ text: String) -> Data { return text.data(using: .utf8)! }

    // MARK: error mapping

    func testServerErrorCodeIsParsed() {
        let data: Data = json(#"{"error":{"code":"invalid_credentials","message":"nope","field":"password"}}"#)
        let error: APIError = APIError.from(status: 401, data: data, retryAfter: nil)
        XCTAssertEqual(error, .server(status: 401, code: "invalid_credentials", message: "nope", field: "password"))
        XCTAssertEqual(error.messageKey, "error.invalid_credentials")
    }

    func testUnknownServerCodeFallsBackToGenericKey() {
        let data: Data = json(#"{"error":{"code":"brand_new_code","message":"x"}}"#)
        let error: APIError = APIError.from(status: 422, data: data, retryAfter: nil)
        XCTAssertEqual(error.code, "brand_new_code")
        XCTAssertEqual(error.messageKey, "error.generic")
    }

    func testUnauthenticatedCodeMapsToUnauthenticated() {
        let data: Data = json(#"{"error":{"code":"unauthenticated","message":"x"}}"#)
        XCTAssertEqual(APIError.from(status: 401, data: data, retryAfter: nil), .unauthenticated)
    }

    func test401WithoutBodyIsUnauthenticated() {
        XCTAssertEqual(APIError.from(status: 401, data: Data(), retryAfter: nil), .unauthenticated)
    }

    func testRateLimitedReadsRetryAfter() {
        XCTAssertEqual(APIError.from(status: 429, data: Data(), retryAfter: "30"), .rateLimited(retryAfter: 30))
        XCTAssertEqual(APIError.from(status: 429, data: Data(), retryAfter: nil), .rateLimited(retryAfter: nil))
    }

    func testServerErrorWithoutBodyIs5xxUnavailable() {
        let error: APIError = APIError.from(status: 503, data: Data(), retryAfter: nil)
        XCTAssertEqual(error.messageKey, "error.unavailable")
    }

    func testTransportErrorsAreMapped() {
        XCTAssertEqual(APIError.from(transportError: URLError(.timedOut)), .timeout)
        XCTAssertEqual(APIError.from(transportError: URLError(.notConnectedToInternet)), .offline)
        XCTAssertEqual(APIError.from(transportError: URLError(.cancelled)), .cancelled)
        XCTAssertEqual(APIError.from(transportError: URLError(.badServerResponse)), .transport)
    }

    // MARK: requests

    func testMutationGetsIdempotencyKeyAndGetDoesNot() throws {
        let c: APIClient = client(StubTransport(), token: "tok")
        let post: URLRequest = try c.makeRequest(.post, path: "/api/v1/auth/login", body: Data(), authorized: false, idempotencyKey: nil)
        XCTAssertEqual(post.value(forHTTPHeaderField: "Idempotency-Key"), "generated-key-0001")
        let explicit: URLRequest = try c.makeRequest(.post, path: "/api/v1/auth/login", body: Data(), authorized: false, idempotencyKey: "retry-key-42")
        XCTAssertEqual(explicit.value(forHTTPHeaderField: "Idempotency-Key"), "retry-key-42")
        let delete: URLRequest = try c.makeRequest(.delete, path: "/api/v1/me/sessions/x", body: nil, authorized: true, idempotencyKey: nil, token: "tok")
        XCTAssertNil(delete.value(forHTTPHeaderField: "Idempotency-Key"), "only POST carries the key")
        let get: URLRequest = try c.makeRequest(.get, path: "/api/v1/me/sessions", body: nil, authorized: true, idempotencyKey: nil)
        XCTAssertNil(get.value(forHTTPHeaderField: "Idempotency-Key"))
        XCTAssertEqual(get.value(forHTTPHeaderField: "Authorization"), "Bearer tok")
    }

    func testRequestHasTimeoutAndUrl() throws {
        let c: APIClient = client(StubTransport())
        let request: URLRequest = try c.makeRequest(.get, path: "/api/v1/x", body: nil, authorized: false, idempotencyKey: nil)
        XCTAssertEqual(request.timeoutInterval, 15)
        XCTAssertEqual(request.url?.absoluteString, "https://ru.dozor.dev/api/v1/x")
        XCTAssertNil(request.value(forHTTPHeaderField: "Authorization"))
    }

    func testAuthorizedWithoutTokenThrowsUnauthenticated() {
        let c: APIClient = client(StubTransport(), token: nil)
        XCTAssertThrowsError(try c.makeRequest(.get, path: "/api/v1/me/sessions", body: nil, authorized: true, idempotencyKey: nil)) { (error: Error) in
            XCTAssertEqual(error as? APIError, .unauthenticated)
        }
    }

    func testPlainHTTPIsRefusedUnlessAllowed() {
        let http: URL = URL(string: "http://localhost:3000")!
        let strict: APIClient = APIClient(baseURL: http, transport: StubTransport(), allowInsecureHTTP: false)
        XCTAssertThrowsError(try strict.makeRequest(.get, path: "/api/v1/x", body: nil, authorized: false, idempotencyKey: nil)) { (error: Error) in
            XCTAssertEqual(error as? APIError, .insecureTransport)
        }
        let lax: APIClient = APIClient(baseURL: http, transport: StubTransport(), allowInsecureHTTP: true)
        XCTAssertNoThrow(try lax.makeRequest(.get, path: "/api/v1/x", body: nil, authorized: false, idempotencyKey: nil))
    }

    // MARK: perform

    func testSuccessDecodesSession() async throws {
        let stub: StubTransport = StubTransport()
        stub.body = json(#"{"user":{"id":"u1","email":"a@b.co","name":null,"locale":"ru","timezone":"Europe/Moscow","extra":1},"tokens":{"access_token":"a","refresh_token":"r","expires_in":900}}"#)
        let source: HTTPDozorSource = HTTPDozorSource(client: client(stub))
        let response: SessionResponse = try await source.verifyEmail(email: "a@b.co", code: "123456")
        XCTAssertEqual(response.user.email, "a@b.co")
        XCTAssertEqual(response.tokens?.accessToken, "a")
        XCTAssertEqual(response.tokens?.expiresIn, 900)
    }

    func testLoginMfaRequiredAndSessionOutcomes() async throws {
        let stub: StubTransport = StubTransport()
        let source: HTTPDozorSource = HTTPDozorSource(client: client(stub))
        stub.body = json(#"{"mfa_required":true,"mfa_ticket":"tk"}"#)
        let first: LoginOutcome = try await source.login(email: "a@b.co", password: "x")
        XCTAssertEqual(first, .mfaRequired(ticket: "tk"))
        stub.body = json(#"{"user":{"id":"u1","email":"a@b.co","name":"A","locale":"en","timezone":"UTC"},"tokens":{"access_token":"a","refresh_token":"r","expires_in":1}}"#)
        let second: LoginOutcome = try await source.login(email: "a@b.co", password: "x")
        if case .session(let response) = second {
            XCTAssertEqual(response.user.name, "A")
        } else {
            XCTFail("expected a session")
        }
    }

    func testMfaBodyHasExactlyOneFactor() async throws {
        let stub: StubTransport = StubTransport()
        stub.body = json(#"{"user":{"id":"u1","email":"a@b.co","name":null,"locale":"ru","timezone":"UTC"}}"#)
        let source: HTTPDozorSource = HTTPDozorSource(client: client(stub))
        _ = try await source.submitMfa(ticket: "tk", factor: .backup("backup-0001"))
        let sent: [String: Any] = try XCTUnwrap(JSONSerialization.jsonObject(with: stub.requests[0].httpBody ?? Data()) as? [String: Any])
        XCTAssertEqual(sent["ticket"] as? String, "tk")
        XCTAssertEqual(sent["backup_code"] as? String, "backup-0001")
        XCTAssertNil(sent["code"])
    }

    func testHTTPErrorIsThrownAsMappedError() async {
        let stub: StubTransport = StubTransport()
        stub.status = 422
        stub.body = json(#"{"error":{"code":"invalid_code","message":"bad"}}"#)
        let source: HTTPDozorSource = HTTPDozorSource(client: client(stub))
        do {
            _ = try await source.verifyEmail(email: "a@b.co", code: "000000")
            XCTFail("expected an error")
        } catch {
            XCTAssertEqual((error as? APIError)?.code, "invalid_code")
        }
    }

    func testOversizedResponseIsRejected() async {
        let stub: StubTransport = StubTransport()
        stub.body = Data(repeating: 0x41, count: 2048)
        let small: APIClient = APIClient(baseURL: URL(string: "https://ru.dozor.dev")!, transport: stub, maxResponseBytes: 1024)
        do {
            _ = try await small.perform(.get, path: "/api/v1/x")
            XCTFail("expected an error")
        } catch {
            XCTAssertEqual(error as? APIError, .responseTooLarge)
        }
    }

    func testGarbageBodyIsInvalidResponse() async {
        let stub: StubTransport = StubTransport()
        stub.body = json("not json")
        let source: HTTPDozorSource = HTTPDozorSource(client: client(stub))
        do {
            _ = try await source.login(email: "a@b.co", password: "x")
            XCTFail("expected an error")
        } catch {
            XCTAssertEqual(error as? APIError, .invalidResponse)
        }
    }

    func testTransportTimeoutSurfacesAsTimeout() async {
        let stub: StubTransport = StubTransport()
        stub.error = URLError(.timedOut)
        let source: HTTPDozorSource = HTTPDozorSource(client: client(stub))
        do {
            try await source.requestPasswordReset(email: "a@b.co")
            XCTFail("expected an error")
        } catch {
            XCTAssertEqual(error as? APIError, .timeout)
        }
    }

    func testAnyAuthorized401IsUnauthenticatedAndNotifiesWithTokenHash() async {
        let stub: StubTransport = StubTransport()
        stub.status = 401
        stub.body = json(#"{"error":{"code":"token_invalid","message":"x"}}"#)
        let c: APIClient = client(stub, token: "tok-1")
        let exp: XCTestExpectation = expectation(description: "expired notification")
        var received: Int?
        let observer: NSObjectProtocol = NotificationCenter.default.addObserver(forName: .dozorSessionExpired, object: nil, queue: nil) { (note: Notification) in
            received = note.userInfo?[dozorTokenHashKey] as? Int
            exp.fulfill()
        }
        defer { NotificationCenter.default.removeObserver(observer) }
        do {
            _ = try await c.perform(.get, path: "/api/v1/me/sessions", authorized: true)
            XCTFail("expected an error")
        } catch {
            XCTAssertEqual(error as? APIError, .unauthenticated)
        }
        await fulfillment(of: [exp], timeout: 2)
        XCTAssertEqual(received, "tok-1".hashValue)
    }

    func testUnauthorized401OnPublicCallKeepsServerCode() async {
        let stub: StubTransport = StubTransport()
        stub.status = 401
        stub.body = json(#"{"error":{"code":"invalid_credentials","message":"x"}}"#)
        do {
            _ = try await client(stub).perform(.post, path: "/api/v1/auth/login", body: Data())
            XCTFail("expected an error")
        } catch {
            XCTAssertEqual((error as? APIError)?.code, "invalid_credentials")
        }
    }

    func testRedirectAnswerIsAnErrorNotASuccess() async {
        let stub: StubTransport = StubTransport()
        stub.status = 302
        stub.headers = ["Location": "https://evil.example/"]
        do {
            _ = try await client(stub, token: "t").perform(.get, path: "/api/v1/me/sessions", authorized: true)
            XCTFail("a 3xx must not count as success")
        } catch {
            XCTAssertNotNil((error as? APIError)?.code)
        }
    }

    func testNoRedirectDelegateRefusesRedirects() {
        let delegate: NoRedirectDelegate = NoRedirectDelegate()
        let url: URL = URL(string: "https://ru.dozor.dev/x")!
        let task: URLSessionTask = URLSession.shared.dataTask(with: url)
        let response: HTTPURLResponse = HTTPURLResponse(url: url, statusCode: 302, httpVersion: nil, headerFields: ["Location": "https://evil.example/"])!
        var called: Bool = false
        var next: URLRequest? = URLRequest(url: url)
        delegate.urlSession(URLSession.shared, task: task, willPerformHTTPRedirection: response, newRequest: URLRequest(url: URL(string: "https://evil.example/")!)) { (r: URLRequest?) in
            called = true
            next = r
        }
        XCTAssertTrue(called)
        XCTAssertNil(next)
    }

    func testTokensAreRedactedInDescriptions() {
        let tokens: MobileTokens = MobileTokens(accessToken: "secret-a", refreshToken: "secret-r", expiresIn: 1)
        XCTAssertFalse("\(tokens)".contains("secret"))
        XCTAssertFalse(String(reflecting: tokens).contains("secret"))
    }
}
