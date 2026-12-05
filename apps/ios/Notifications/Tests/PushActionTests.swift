import UserNotifications
import XCTest
@testable import Dozor

/// Transport stub that answers each request with the next scripted answer and records what was sent.
final class PushStubTransport: HTTPTransport, @unchecked Sendable {
    enum Answer {
        case status(Int, String)
        case failure(Error)
    }

    private let lock: NSLock = NSLock()
    private var recorded: [URLRequest] = []
    private var answers: [Answer]

    init(_ answers: [Answer]) {
        self.answers = answers
    }

    var requests: [URLRequest] {
        lock.lock(); defer { lock.unlock() }
        return recorded
    }

    func send(_ request: URLRequest, maxBytes: Int) async throws -> (Data, HTTPURLResponse) {
        let answer: Answer
        lock.lock()
        recorded.append(request)
        answer = answers.isEmpty ? .status(500, "") : answers.removeFirst()
        lock.unlock()
        switch answer {
        case .failure(let error):
            throw error
        case .status(let code, let body):
            let response: HTTPURLResponse = HTTPURLResponse(url: request.url!, statusCode: code, httpVersion: "HTTP/1.1", headerFields: [:])!
            return (Data(body.utf8), response)
        }
    }
}

final class PushActionTests: XCTestCase {
    static let base: URL = URL(string: "https://ru.dozor.dev")!
    static let sessionToken: String = "session-access-token"

    static let incidentJSON: String = """
    {"id": "\(PushPayloadTests.incidentID)", "number": 147, "env_id": "e1", "severity": "critical", "status": "acknowledged",
     "title": "gateway", "started_at": "2026-12-04T03:00:00Z", "acked_at": "2026-12-04T03:12:00Z", "acked_by": "u1",
     "escalated": false, "escalation_level": 0}
    """

    private func push(token: String? = PushPayloadTests.token, level: Int? = nil) -> IncidentPush {
        return IncidentPush(
            incidentID: PushPayloadTests.incidentID, number: 147, severity: .critical, title: "gateway", envID: nil,
            escalateAt: nil, actionToken: token, escalationLevel: level, event: nil, interruption: .critical, category: PushCategories.incident
        )
    }

    private func performer(_ transport: PushStubTransport, lookup: PushSessionLookup) -> PushActionPerformer {
        return PushActionPerformer(
            transport: transport,
            lookup: { lookup },
            allowInsecureHTTP: false,
            timeout: 10,
            pause: { (_: UInt64) in }
        )
    }

    private var signedIn: PushSessionLookup {
        return .signedIn(baseURL: PushActionTests.base, accessToken: PushActionTests.sessionToken, owner: "cloud:ru|u1")
    }

    private func body(_ request: URLRequest) throws -> [String: AnyHashable]? {
        guard let data: Data = request.httpBody else { return nil }
        return try JSONSerialization.jsonObject(with: data) as? [String: AnyHashable]
    }

    // MARK: identifiers and mapping

    func testActionIdentifiersMatchTheContract() {
        XCTAssertEqual(PushAction.allCases.map { (action: PushAction) -> String in action.rawValue }, ["ACK", "ESCALATE", "SNOOZE"])
        XCTAssertEqual(PushCategories.incident, "INCIDENT")
        XCTAssertNil(PushAction(rawValue: "com.apple.UNNotificationDefaultActionIdentifier"))
    }

    func testCategoryCarriesTheThreeActionsAndNoneOpensTheApp() {
        let category: UNNotificationCategory = PushCategories.incidentCategory()
        XCTAssertEqual(category.identifier, "INCIDENT")
        XCTAssertEqual(category.actions.map { (action: UNNotificationAction) -> String in action.identifier }, ["ACK", "ESCALATE", "SNOOZE"])
        for action: UNNotificationAction in category.actions {
            XCTAssertFalse(action.options.contains(.foreground), "runs in the background, the app does not open")
            XCTAssertFalse(action.options.contains(.authenticationRequired), "one tap from the lock screen")
        }
    }

    func testAckMapsToAckWithSourceIOS() throws {
        let request: PushActionRequest = PushActionMapper.request(for: .ack, push: push())
        XCTAssertEqual(request.path, "/api/v1/incidents/" + PushPayloadTests.incidentID + "/ack")
        let sent: [String: String]? = try request.body.flatMap { try JSONDecoder().decode([String: String].self, from: $0) }
        XCTAssertEqual(sent, ["source": "ios"])
    }

    func testEscalateSendsTheLevelOfThePushOrNoBody() throws {
        let withLevel: PushActionRequest = PushActionMapper.request(for: .escalate, push: push(level: 2))
        XCTAssertEqual(withLevel.path, "/api/v1/incidents/" + PushPayloadTests.incidentID + "/escalate")
        let sent: [String: Int]? = try withLevel.body.flatMap { try JSONDecoder().decode([String: Int].self, from: $0) }
        XCTAssertEqual(sent, ["expect_level": 2])
        let blind: PushActionRequest = PushActionMapper.request(for: .escalate, push: push(level: nil))
        XCTAssertNil(blind.body, "no level in the push: the endpoint behaves as before T-232")
    }

    func testSnoozeIsTenMinutes() throws {
        let request: PushActionRequest = PushActionMapper.request(for: .snooze, push: push())
        XCTAssertEqual(request.path, "/api/v1/incidents/" + PushPayloadTests.incidentID + "/snooze")
        let sent: [String: Int]? = try request.body.flatMap { try JSONDecoder().decode([String: Int].self, from: $0) }
        XCTAssertEqual(sent, ["minutes": 10])
    }

    // MARK: token and fallback

    func testTokenIsUsedFirstAndTheAppNeedNotBeOpen() async throws {
        let stub: PushStubTransport = PushStubTransport([.status(200, PushActionTests.incidentJSON)])
        let outcome: PushActionOutcome = await performer(stub, lookup: signedIn).perform(.ack, push: push(), idempotencyKey: "key-1")
        guard case .done(let incident) = outcome else { return XCTFail("expected done, got \(outcome)") }
        XCTAssertEqual(incident?.status, .acknowledged)
        XCTAssertEqual(stub.requests.count, 1)
        let request: URLRequest = stub.requests[0]
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(request.url?.absoluteString, "https://ru.dozor.dev/api/v1/incidents/" + PushPayloadTests.incidentID + "/ack")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer " + PushPayloadTests.token)
        XCTAssertEqual(request.value(forHTTPHeaderField: "Idempotency-Key"), "key-1")
        XCTAssertEqual(request.value(forHTTPHeaderField: "X-Dozor-Client"), "ios")
        XCTAssertEqual(try body(request), ["source": "ios"])
    }

    func testTokenWorksWhileTheKeychainIsLockedWithTheRegisteredServer() async {
        let stub: PushStubTransport = PushStubTransport([.status(200, PushActionTests.incidentJSON)])
        let outcome: PushActionOutcome = await performer(stub, lookup: .unknown(baseURL: PushActionTests.base)).perform(.ack, push: push(), idempotencyKey: "k")
        guard case .done = outcome else { return XCTFail("expected done, got \(outcome)") }
        XCTAssertEqual(stub.requests.count, 1)
    }

    func testRefusedTokenFallsBackToTheSessionWithTheSameKey() async {
        for code: String in ["token_invalid", "token_expired"] {
            let stub: PushStubTransport = PushStubTransport([
                .status(401, #"{"error":{"code":"\#(code)","message":"open the app"}}"#),
                .status(200, PushActionTests.incidentJSON),
            ])
            let outcome: PushActionOutcome = await performer(stub, lookup: signedIn).perform(.ack, push: push(), idempotencyKey: "key-7")
            guard case .done = outcome else { return XCTFail("\(code): expected done, got \(outcome)") }
            XCTAssertEqual(stub.requests.count, 2, code)
            XCTAssertEqual(stub.requests[1].value(forHTTPHeaderField: "Authorization"), "Bearer " + PushActionTests.sessionToken, code)
            XCTAssertEqual(stub.requests[1].value(forHTTPHeaderField: "Idempotency-Key"), "key-7", "the repeat of an applied action is a no-op")
            XCTAssertEqual(stub.requests[1].url, stub.requests[0].url)
            XCTAssertEqual(stub.requests[1].httpBody, stub.requests[0].httpBody)
        }
    }

    func testRefusedTokenWithoutSessionNeedsSignIn() async {
        let stub: PushStubTransport = PushStubTransport([.status(401, #"{"error":{"code":"token_invalid","message":"x"}}"#)])
        let outcome: PushActionOutcome = await performer(stub, lookup: .unknown(baseURL: PushActionTests.base)).perform(.ack, push: push(), idempotencyKey: "k")
        XCTAssertEqual(outcome, .signInNeeded)
        XCTAssertEqual(stub.requests.count, 1)
    }

    func testRefusedSessionToo() async {
        let stub: PushStubTransport = PushStubTransport([.status(401, ""), .status(401, "")])
        let outcome: PushActionOutcome = await performer(stub, lookup: signedIn).perform(.snooze, push: push(), idempotencyKey: "k")
        XCTAssertEqual(outcome, .signInNeeded)
        XCTAssertEqual(stub.requests.count, 2)
    }

    func testPushWithoutTokenUsesTheSession() async {
        let stub: PushStubTransport = PushStubTransport([.status(200, PushActionTests.incidentJSON)])
        let outcome: PushActionOutcome = await performer(stub, lookup: signedIn).perform(.ack, push: push(token: nil), idempotencyKey: "k")
        guard case .done = outcome else { return XCTFail("expected done, got \(outcome)") }
        XCTAssertEqual(stub.requests.first?.value(forHTTPHeaderField: "Authorization"), "Bearer " + PushActionTests.sessionToken)
    }

    func testSignedOutPhoneNeverActsEvenWithAToken() async {
        let stub: PushStubTransport = PushStubTransport([.status(200, PushActionTests.incidentJSON)])
        let outcome: PushActionOutcome = await performer(stub, lookup: .signedOut).perform(.ack, push: push(), idempotencyKey: "k")
        XCTAssertEqual(outcome, .signInNeeded)
        XCTAssertTrue(stub.requests.isEmpty)
    }

    func testUnknownServerSendsNothing() async {
        let stub: PushStubTransport = PushStubTransport([])
        let outcome: PushActionOutcome = await performer(stub, lookup: .unknown(baseURL: nil)).perform(.ack, push: push(), idempotencyKey: "k")
        XCTAssertEqual(outcome, .unavailable)
        XCTAssertTrue(stub.requests.isEmpty)
    }

    func testNoTokenAndNoSessionSendsNothing() async {
        let stub: PushStubTransport = PushStubTransport([])
        let outcome: PushActionOutcome = await performer(stub, lookup: .unknown(baseURL: PushActionTests.base)).perform(.ack, push: push(token: nil), idempotencyKey: "k")
        XCTAssertEqual(outcome, .signInNeeded)
        XCTAssertTrue(stub.requests.isEmpty)
    }

    func testOfflineIsRepeatedOnceWithTheSameKeyThenNotSentWithoutFallback() async {
        let stub: PushStubTransport = PushStubTransport([.failure(URLError(.notConnectedToInternet)), .failure(URLError(.notConnectedToInternet))])
        let outcome: PushActionOutcome = await performer(stub, lookup: signedIn).perform(.ack, push: push(), idempotencyKey: "key-9")
        XCTAssertEqual(outcome, .notSent(.offline))
        XCTAssertEqual(stub.requests.count, 2)
        for request: URLRequest in stub.requests {
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer " + PushPayloadTests.token)
            XCTAssertEqual(request.value(forHTTPHeaderField: "Idempotency-Key"), "key-9")
        }
    }

    func testRetryAfterTimeoutThatUsedTheTokenEndsOnTheSession() async {
        // The first try reached the server and used the token, the answer was lost; the repeat is refused, the session repeats
        // the same key (the server answers it from its idempotency store).
        let stub: PushStubTransport = PushStubTransport([
            .failure(URLError(.timedOut)),
            .status(401, #"{"error":{"code":"token_invalid","message":"x"}}"#),
            .status(200, PushActionTests.incidentJSON),
        ])
        let outcome: PushActionOutcome = await performer(stub, lookup: signedIn).perform(.ack, push: push(), idempotencyKey: "key-3")
        guard case .done = outcome else { return XCTFail("expected done, got \(outcome)") }
        XCTAssertEqual(stub.requests.map { (r: URLRequest) -> String? in r.value(forHTTPHeaderField: "Idempotency-Key") }, ["key-3", "key-3", "key-3"])
    }

    func testDefiniteRefusalEndsWithoutFallback() async {
        let stub: PushStubTransport = PushStubTransport([.status(409, #"{"error":{"code":"conflict","message":"already resolved"}}"#)])
        let outcome: PushActionOutcome = await performer(stub, lookup: signedIn).perform(.ack, push: push(), idempotencyKey: "k")
        XCTAssertEqual(outcome, .refused(.server(status: 409, code: "conflict", message: "already resolved", field: nil)))
        XCTAssertEqual(stub.requests.count, 1)
    }

    func testUnreadableSuccessIsStillDone() async {
        let stub: PushStubTransport = PushStubTransport([.status(200, "not json")])
        let outcome: PushActionOutcome = await performer(stub, lookup: signedIn).perform(.ack, push: push(), idempotencyKey: "k")
        XCTAssertEqual(outcome, .done(nil))
    }

    func testPlainHTTPIsRefusedOutsideDebug() async {
        let stub: PushStubTransport = PushStubTransport([])
        let lookup: PushSessionLookup = .signedIn(baseURL: URL(string: "http://10.0.0.5:3000")!, accessToken: "s", owner: "o")
        let outcome: PushActionOutcome = await performer(stub, lookup: lookup).perform(.ack, push: push(), idempotencyKey: "k")
        XCTAssertEqual(outcome, .refused(.insecureTransport))
        XCTAssertTrue(stub.requests.isEmpty, "a token never goes over plain http in release")
    }

    func testOnlyARefusedSessionTokenAnnouncesSessionExpiry() async {
        var hashes: [Int] = []
        let observer: NSObjectProtocol = NotificationCenter.default.addObserver(forName: .dozorSessionExpired, object: nil, queue: nil) { (note: Notification) in
            if let hash: Int = note.userInfo?[dozorTokenHashKey] as? Int { hashes.append(hash) }
        }
        defer { NotificationCenter.default.removeObserver(observer) }
        let stub: PushStubTransport = PushStubTransport([.status(401, ""), .status(401, "")])
        _ = await performer(stub, lookup: signedIn).perform(.ack, push: push(), idempotencyKey: "k")
        XCTAssertEqual(hashes, [PushActionTests.sessionToken.hashValue], "the action token's 401 says nothing about the session")
    }

    func testCredentialOrder() {
        XCTAssertEqual(PushActionPerformer.credentials(push: push(), lookup: signedIn), [.actionToken(PushPayloadTests.token), .session(PushActionTests.sessionToken)])
        XCTAssertEqual(PushActionPerformer.credentials(push: push(token: nil), lookup: signedIn), [.session(PushActionTests.sessionToken)])
        XCTAssertEqual(PushActionPerformer.credentials(push: push(), lookup: .unknown(baseURL: nil)), [.actionToken(PushPayloadTests.token)])
    }

    // MARK: keys and notices

    func testRetryKeyComesFromTheNoticeOnlyForTheSameAction() {
        let info: [AnyHashable: Any] = [PushActionKeys.retryKey: ["ACK": "key-ack"]]
        XCTAssertEqual(PushActionKeys.key(userInfo: info, action: .ack, make: { "new" }), "key-ack")
        XCTAssertEqual(PushActionKeys.key(userInfo: info, action: .escalate, make: { "new" }), "new")
        XCTAssertEqual(PushActionKeys.key(userInfo: [:], action: .ack, make: { "new" }), "new")
    }

    func testNotices() {
        let p: IncidentPush = push()
        let done: PushNotice? = PushNoticeLogic.notice(for: .done(nil), action: .ack, push: p)
        XCTAssertEqual(done?.kind, .confirmation)
        XCTAssertEqual(done?.offersRetry, false)

        let offline: PushNotice? = PushNoticeLogic.notice(for: .notSent(.offline), action: .ack, push: p)
        XCTAssertEqual(offline?.kind, .failure)
        XCTAssertEqual(offline?.offersRetry, true)
        XCTAssertEqual(offline?.keepsToken, true)

        for outcome: PushActionOutcome in [.signInNeeded, .unavailable, .refused(.server(status: 409, code: "conflict", message: "", field: nil))] {
            let notice: PushNotice? = PushNoticeLogic.notice(for: outcome, action: .escalate, push: p)
            XCTAssertEqual(notice?.kind, .failure)
            XCTAssertEqual(notice?.offersRetry, false)
            XCTAssertEqual(notice?.keepsToken, false, "a used or refused token is never copied")
        }
    }

    func testNoticeUserInfoDropsTheTokenUnlessItOffersARetry() {
        let block: [String: String] = ["incident_id": PushPayloadTests.incidentID, "number": "147", "action_token": PushPayloadTests.token]
        let failed: PushNotice = PushNotice(kind: .failure, title: "t", body: "b", offersRetry: false, keepsToken: false)
        let info: [AnyHashable: Any] = PushNoticeContent.userInfo(failed, action: .ack, key: "k", block: block)
        let data: [String: String]? = info[PushPayloadParser.blockKey] as? [String: String]
        XCTAssertNil(data?["action_token"])
        XCTAssertNil(info[PushActionKeys.retryKey])
        XCTAssertEqual(info[PushNotificationCoordinator.noticeKey] as? Bool, true)
        // Still opens the incident on a tap.
        XCTAssertEqual(PushPayloadParser.parse(info)?.incidentID, PushPayloadTests.incidentID)

        let retry: PushNotice = PushNotice(kind: .failure, title: "t", body: "b", offersRetry: true, keepsToken: true)
        let retryInfo: [AnyHashable: Any] = PushNoticeContent.userInfo(retry, action: .escalate, key: "key-e", block: block)
        XCTAssertEqual((retryInfo[PushPayloadParser.blockKey] as? [String: String])?["action_token"], PushPayloadTests.token)
        XCTAssertEqual(PushActionKeys.key(userInfo: retryInfo, action: .escalate, make: { "new" }), "key-e")
    }

    // MARK: session lookup

    private func stored(target: String = "cloud:ru") -> StoredSession {
        let user: SessionUser = SessionUser(id: "u1", email: "a@b.c", name: nil, locale: "ru", timezone: "Europe/Moscow")
        return StoredSession(user: user, tokens: MobileTokens(accessToken: "acc", refreshToken: "ref", expiresIn: 900), savedAt: Date(), serverTarget: target)
    }

    func testSessionLookupFollowsTheSessionManagerRules() {
        XCTAssertEqual(
            PushSessionResolver.resolve(vault: .session(stored()), installed: true, protectedDataAvailable: true, pushTarget: nil),
            .signedIn(baseURL: URL(string: "https://ru.dozor.dev")!, accessToken: "acc", owner: "cloud:ru|u1")
        )
        XCTAssertEqual(
            PushSessionResolver.resolve(vault: .session(stored()), installed: false, protectedDataAvailable: true, pushTarget: nil),
            .signedOut, "a leftover of an earlier install"
        )
        XCTAssertEqual(
            PushSessionResolver.resolve(vault: .session(stored(target: "garbage")), installed: true, protectedDataAvailable: true, pushTarget: nil),
            .signedOut
        )
        XCTAssertEqual(PushSessionResolver.resolve(vault: .none, installed: true, protectedDataAvailable: true, pushTarget: "cloud:eu"), .signedOut)
        XCTAssertEqual(
            PushSessionResolver.resolve(vault: .unavailable, installed: true, protectedDataAvailable: false, pushTarget: "cloud:eu"),
            .unknown(baseURL: URL(string: "https://eu.dozor.dev")!)
        )
        XCTAssertEqual(PushSessionResolver.resolve(vault: .unavailable, installed: true, protectedDataAvailable: false, pushTarget: nil), .unknown(baseURL: nil))
    }
}
