import UserNotifications
import XCTest
@testable import Dozor

/// Transport stub that answers each request with the next scripted answer and records what was sent.
/// `onSend` runs for every request (the deadline tests move a manual clock there).
final class PushStubTransport: HTTPTransport, @unchecked Sendable {
    enum Answer {
        case status(Int, String)
        case failure(Error)
    }

    private let lock: NSLock = NSLock()
    private var recorded: [URLRequest] = []
    private var answers: [Answer]
    private let onSend: (@Sendable () -> Void)?

    init(_ answers: [Answer], onSend: (@Sendable () -> Void)? = nil) {
        self.answers = answers
        self.onSend = onSend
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
        onSend?()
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
    static let base: URL = URL(string: "https://app.dozor.run")!
    static let sessionToken: String = "session-access-token"
    static let owner: String = "cloud:ru|u1"
    /// When the notification was delivered in most tests; the phone was registered for `owner` an hour before.
    static let delivered: Date = Date(timeIntervalSince1970: 1_800_000_000)
    static let registeredOwner: PushDeviceOwner = PushDeviceOwner(owner: owner, since: delivered.addingTimeInterval(-3600))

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

    private func performer(
        _ transport: PushStubTransport,
        session: PushSessionLookup,
        registered: PushDeviceOwner? = PushActionTests.registeredOwner,
        clock: DozorClock = DozorClock.system,
        pause: @escaping @Sendable (TimeInterval) async -> Void = { (_: TimeInterval) in }
    ) -> PushActionPerformer {
        let context: PushActionContext = PushActionContext(session: session, registered: registered)
        return PushActionPerformer(
            transport: transport,
            lookup: { context },
            allowInsecureHTTP: false,
            timeout: 10,
            deadline: PushActionPerformer.defaultDeadline,
            clock: clock,
            pause: pause
        )
    }

    private func run(_ performer: PushActionPerformer, _ action: PushAction = .ack, push: IncidentPush? = nil, key: String = "key-0001", deliveredAt: Date = PushActionTests.delivered) async -> PushActionOutcome {
        return await performer.perform(action, push: push ?? self.push(), deliveredAt: deliveredAt, idempotencyKey: key)
    }

    private var signedIn: PushSessionLookup {
        return .signedIn(baseURL: PushActionTests.base, accessToken: PushActionTests.sessionToken, owner: PushActionTests.owner)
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
            XCTAssertFalse(action.options.contains(.authenticationRequired), "one tap from the lock screen (interim, Q-116)")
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
        let outcome: PushActionOutcome = await run(performer(stub, session: signedIn), key: "key-0001")
        guard case .done(let incident) = outcome else { return XCTFail("expected done, got \(outcome)") }
        XCTAssertEqual(incident?.status, .acknowledged)
        XCTAssertEqual(stub.requests.count, 1)
        let request: URLRequest = stub.requests[0]
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(request.url?.absoluteString, "https://app.dozor.run/api/v1/incidents/" + PushPayloadTests.incidentID + "/ack")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer " + PushPayloadTests.token)
        XCTAssertEqual(request.value(forHTTPHeaderField: "Idempotency-Key"), "key-0001")
        XCTAssertEqual(request.value(forHTTPHeaderField: "X-Dozor-Client"), "ios")
        XCTAssertEqual(try body(request), ["source": "ios"])
    }

    func testRefusedTokenFallsBackToTheSessionWithTheSameKey() async {
        for code: String in ["token_invalid", "token_expired"] {
            let stub: PushStubTransport = PushStubTransport([
                .status(401, #"{"error":{"code":"\#(code)","message":"open the app"}}"#),
                .status(200, PushActionTests.incidentJSON),
            ])
            let outcome: PushActionOutcome = await run(performer(stub, session: signedIn), key: "key-0007")
            guard case .done = outcome else { return XCTFail("\(code): expected done, got \(outcome)") }
            XCTAssertEqual(stub.requests.count, 2, code)
            XCTAssertEqual(stub.requests[1].value(forHTTPHeaderField: "Authorization"), "Bearer " + PushActionTests.sessionToken, code)
            XCTAssertEqual(stub.requests[1].value(forHTTPHeaderField: "Idempotency-Key"), "key-0007", "the repeat of an applied action is a no-op")
            XCTAssertEqual(stub.requests[1].url, stub.requests[0].url)
            XCTAssertEqual(stub.requests[1].httpBody, stub.requests[0].httpBody)
        }
    }

    func testRefusedSessionToo() async {
        let stub: PushStubTransport = PushStubTransport([.status(401, ""), .status(401, "")])
        let outcome: PushActionOutcome = await run(performer(stub, session: signedIn), .snooze)
        XCTAssertEqual(outcome, .signInNeeded)
        XCTAssertEqual(stub.requests.count, 2)
    }

    func testPushWithoutTokenUsesTheSession() async {
        let stub: PushStubTransport = PushStubTransport([.status(200, PushActionTests.incidentJSON)])
        let outcome: PushActionOutcome = await run(performer(stub, session: signedIn), push: push(token: nil))
        guard case .done = outcome else { return XCTFail("expected done, got \(outcome)") }
        XCTAssertEqual(stub.requests.first?.value(forHTTPHeaderField: "Authorization"), "Bearer " + PushActionTests.sessionToken)
    }

    func testSignedOutPhoneNeverActsEvenWithAToken() async {
        let stub: PushStubTransport = PushStubTransport([.status(200, PushActionTests.incidentJSON)])
        let outcome: PushActionOutcome = await run(performer(stub, session: .signedOut))
        XCTAssertEqual(outcome, .signInNeeded)
        XCTAssertTrue(stub.requests.isEmpty)
    }

    func testUnreadableKeychainSendsNothing() async {
        let stub: PushStubTransport = PushStubTransport([.status(200, PushActionTests.incidentJSON)])
        let outcome: PushActionOutcome = await run(performer(stub, session: .unavailable))
        XCTAssertEqual(outcome, .unavailable)
        XCTAssertTrue(stub.requests.isEmpty)
    }

    func testNoTokenAndNoSessionTokenSendsNothing() async {
        let stub: PushStubTransport = PushStubTransport([])
        let session: PushSessionLookup = .signedIn(baseURL: PushActionTests.base, accessToken: "", owner: PushActionTests.owner)
        let outcome: PushActionOutcome = await run(performer(stub, session: session), push: push(token: nil))
        XCTAssertEqual(outcome, .signInNeeded)
        XCTAssertTrue(stub.requests.isEmpty)
    }

    func testOfflineIsRepeatedOnceWithTheSameKeyThenNotSentWithoutFallback() async {
        let stub: PushStubTransport = PushStubTransport([.failure(URLError(.notConnectedToInternet)), .failure(URLError(.notConnectedToInternet))])
        let outcome: PushActionOutcome = await run(performer(stub, session: signedIn), key: "key-0009")
        XCTAssertEqual(outcome, .notSent(.offline))
        XCTAssertEqual(stub.requests.count, 2)
        for request: URLRequest in stub.requests {
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer " + PushPayloadTests.token)
            XCTAssertEqual(request.value(forHTTPHeaderField: "Idempotency-Key"), "key-0009")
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
        let outcome: PushActionOutcome = await run(performer(stub, session: signedIn), key: "key-0003")
        guard case .done = outcome else { return XCTFail("expected done, got \(outcome)") }
        XCTAssertEqual(stub.requests.map { (r: URLRequest) -> String? in r.value(forHTTPHeaderField: "Idempotency-Key") }, ["key-0003", "key-0003", "key-0003"])
    }

    func testDefiniteRefusalEndsWithoutFallback() async {
        let stub: PushStubTransport = PushStubTransport([.status(409, #"{"error":{"code":"conflict","message":"already resolved"}}"#)])
        let outcome: PushActionOutcome = await run(performer(stub, session: signedIn))
        XCTAssertEqual(outcome, .refused(.server(status: 409, code: "conflict", message: "already resolved", field: nil)))
        XCTAssertEqual(stub.requests.count, 1)
    }

    func testUnreadableSuccessIsStillDone() async {
        let stub: PushStubTransport = PushStubTransport([.status(200, "not json")])
        let outcome: PushActionOutcome = await run(performer(stub, session: signedIn))
        XCTAssertEqual(outcome, .done(nil))
    }

    func testPlainHTTPIsRefusedOutsideDebug() async {
        let stub: PushStubTransport = PushStubTransport([])
        let session: PushSessionLookup = .signedIn(baseURL: URL(string: "http://10.0.0.5:3000")!, accessToken: "s", owner: "custom:http://10.0.0.5:3000|u1")
        let registered: PushDeviceOwner = PushDeviceOwner(owner: "custom:http://10.0.0.5:3000|u1", since: Date.distantPast)
        let outcome: PushActionOutcome = await run(performer(stub, session: session, registered: registered))
        XCTAssertEqual(outcome, .refused(.insecureTransport))
        XCTAssertTrue(stub.requests.isEmpty, "a token never goes over plain http in release")
    }

    func testARefusedSessionTokenAnnouncesSessionExpiry() async {
        let expected: Int = PushActionTests.sessionToken.hashValue
        let exp: XCTestExpectation = expectation(forNotification: .dozorSessionExpired, object: nil) { (note: Notification) -> Bool in
            return (note.userInfo?[dozorTokenHashKey] as? Int) == expected
        }
        let stub: PushStubTransport = PushStubTransport([.status(401, ""), .status(401, "")])
        _ = await run(performer(stub, session: signedIn))
        await fulfillment(of: [exp], timeout: 2)
    }

    func testARefusedActionTokenDoesNotAnnounceSessionExpiry() async {
        let tokenHash: Int = PushPayloadTests.token.hashValue
        let exp: XCTestExpectation = expectation(forNotification: .dozorSessionExpired, object: nil) { (note: Notification) -> Bool in
            return (note.userInfo?[dozorTokenHashKey] as? Int) == tokenHash
        }
        exp.isInverted = true
        let stub: PushStubTransport = PushStubTransport([.status(401, ""), .status(200, PushActionTests.incidentJSON)])
        _ = await run(performer(stub, session: signedIn))
        await fulfillment(of: [exp], timeout: 0.5)
    }

    func testCredentialOrder() {
        XCTAssertEqual(PushActionPerformer.credentials(push: push(), lookup: signedIn), [.actionToken(PushPayloadTests.token), .session(PushActionTests.sessionToken)])
        XCTAssertEqual(PushActionPerformer.credentials(push: push(token: nil), lookup: signedIn), [.session(PushActionTests.sessionToken)])
        XCTAssertEqual(PushActionPerformer.credentials(push: push(), lookup: .signedOut), [.actionToken(PushPayloadTests.token)])
    }

    // MARK: account switch (review round 1)

    func testOwnerGuard() {
        let since: Date = PushActionTests.delivered
        let device: PushDeviceOwner = PushDeviceOwner(owner: "cloud:ru|b", since: since)
        XCTAssertTrue(PushOwnerGuard.allows(currentOwner: "cloud:ru|b", registered: device, deliveredAt: since))
        XCTAssertTrue(PushOwnerGuard.allows(currentOwner: "cloud:ru|b", registered: device, deliveredAt: since.addingTimeInterval(60)))
        XCTAssertFalse(PushOwnerGuard.allows(currentOwner: "cloud:ru|b", registered: device, deliveredAt: since.addingTimeInterval(-1)), "delivered before the registration")
        XCTAssertFalse(PushOwnerGuard.allows(currentOwner: "cloud:ru|a", registered: device, deliveredAt: since.addingTimeInterval(60)), "another user")
        XCTAssertFalse(PushOwnerGuard.allows(currentOwner: "cloud:eu|b", registered: device, deliveredAt: since.addingTimeInterval(60)), "another server")
        XCTAssertFalse(PushOwnerGuard.allows(currentOwner: "cloud:ru|b", registered: nil, deliveredAt: since), "not registered (after sign-out)")
    }

    func testRegistrationKeepsTheFirstTimeOfTheSameOwnerOnly() {
        let t0: Date = PushActionTests.delivered
        let first: PushDeviceOwner = PushOwnerGuard.afterRegistration(previous: nil, owner: "cloud:ru|a", startedAt: t0)
        XCTAssertEqual(first, PushDeviceOwner(owner: "cloud:ru|a", since: t0))
        // The weekly renewal keeps the start: earlier pages of the same person stay usable.
        XCTAssertEqual(PushOwnerGuard.afterRegistration(previous: first, owner: "cloud:ru|a", startedAt: t0.addingTimeInterval(7 * 86_400)), first)
        let next: PushDeviceOwner = PushOwnerGuard.afterRegistration(previous: first, owner: "cloud:ru|b", startedAt: t0.addingTimeInterval(100))
        XCTAssertEqual(next, PushDeviceOwner(owner: "cloud:ru|b", since: t0.addingTimeInterval(100)))
    }

    /// Scenario a: A signs out, B signs in on the same server; A's page still on the lock screen must not act, neither with A's token
    /// (it would ack as A) nor through the 401 fallback (it would ack as B).
    func testPageOfThePreviousAccountOnTheSameServerSendsNothing() async {
        let switchAt: Date = PushActionTests.delivered
        let sessionB: PushSessionLookup = .signedIn(baseURL: PushActionTests.base, accessToken: "token-of-b", owner: "cloud:ru|b")
        let registeredB: PushDeviceOwner = PushDeviceOwner(owner: "cloud:ru|b", since: switchAt)
        for token: String? in [PushPayloadTests.token, nil] {
            let stub: PushStubTransport = PushStubTransport([.status(401, ""), .status(200, PushActionTests.incidentJSON)])
            let outcome: PushActionOutcome = await run(performer(stub, session: sessionB, registered: registeredB), push: push(token: token), deliveredAt: switchAt.addingTimeInterval(-600))
            XCTAssertEqual(outcome, .signInNeeded)
            XCTAssertTrue(stub.requests.isEmpty, "nothing is sent for a page of the previous account")
        }
        // B signed in but the phone is not registered for B yet (the record of A was dropped at sign-out): nothing acts either.
        let stub: PushStubTransport = PushStubTransport([.status(200, PushActionTests.incidentJSON)])
        let outcome: PushActionOutcome = await run(performer(stub, session: sessionB, registered: nil), deliveredAt: switchAt.addingTimeInterval(600))
        XCTAssertEqual(outcome, .signInNeeded)
        XCTAssertTrue(stub.requests.isEmpty)
    }

    /// Scenario b: A signs out and signs into a custom server X; A's token and incident id must never go to X.
    func testPageOfTheCloudAccountIsNotSentToANewServer() async {
        let switchAt: Date = PushActionTests.delivered
        let sessionX: PushSessionLookup = .signedIn(baseURL: URL(string: "https://mon.example.com")!, accessToken: "token-on-x", owner: "custom:https://mon.example.com|u1")
        // Registered for X after the switch: the old page was delivered before it.
        let registeredX: PushDeviceOwner = PushDeviceOwner(owner: "custom:https://mon.example.com|u1", since: switchAt)
        let stub: PushStubTransport = PushStubTransport([.status(200, PushActionTests.incidentJSON)])
        let outcome: PushActionOutcome = await run(performer(stub, session: sessionX, registered: registeredX), deliveredAt: switchAt.addingTimeInterval(-60))
        XCTAssertEqual(outcome, .signInNeeded)
        XCTAssertTrue(stub.requests.isEmpty, "the token of the cloud account never reaches another server")
        // A stale record of the cloud account does not match the new session either.
        let stale: PushStubTransport = PushStubTransport([.status(200, PushActionTests.incidentJSON)])
        let staleOutcome: PushActionOutcome = await run(performer(stale, session: sessionX, registered: PushActionTests.registeredOwner))
        XCTAssertEqual(staleOutcome, .signInNeeded)
        XCTAssertTrue(stale.requests.isEmpty)
    }

    // MARK: deadline (review round 1)

    func testEachTryGetsAtMostTheTimeThatIsLeft() async {
        let manual: ManualClock = ManualClock(PushActionTests.delivered)
        // Every answer comes after 10 s: timeout, pause 1.5 s, 401 on the repeat at 21.5 s, then the session gets the 3.5 s left.
        let stub: PushStubTransport = PushStubTransport(
            [.failure(URLError(.timedOut)), .status(401, ""), .status(200, PushActionTests.incidentJSON)],
            onSend: { manual.advance(by: 10) }
        )
        let p: PushActionPerformer = performer(stub, session: signedIn, clock: manual.clock, pause: { (seconds: TimeInterval) in manual.advance(by: seconds) })
        let outcome: PushActionOutcome = await run(p)
        guard case .done = outcome else { return XCTFail("expected done, got \(outcome)") }
        XCTAssertEqual(stub.requests.map { (r: URLRequest) -> TimeInterval in r.timeoutInterval }, [10, 10, 3.5])
    }

    func testNothingStartsAfterTheDeadline() async {
        let manual: ManualClock = ManualClock(PushActionTests.delivered)
        // Answers after 12 s: timeout at 12, pause to 13.5, 401 at 25.5; no time is left for the session.
        let stub: PushStubTransport = PushStubTransport(
            [.failure(URLError(.timedOut)), .status(401, ""), .status(200, PushActionTests.incidentJSON)],
            onSend: { manual.advance(by: 12) }
        )
        let p: PushActionPerformer = performer(stub, session: signedIn, clock: manual.clock, pause: { (seconds: TimeInterval) in manual.advance(by: seconds) })
        let outcome: PushActionOutcome = await run(p)
        XCTAssertEqual(outcome, .notSent(.timeout))
        XCTAssertEqual(stub.requests.count, 2, "the session fallback did not start")
    }

    func testNoPauseWhenTheRepeatWouldNotFit() async {
        let manual: ManualClock = ManualClock(PushActionTests.delivered)
        let stub: PushStubTransport = PushStubTransport([.failure(URLError(.timedOut))], onSend: { manual.advance(by: 22) })
        // The pause moves the clock: if it ran, the clock would read 23.5 s.
        let p: PushActionPerformer = performer(stub, session: signedIn, clock: manual.clock, pause: { (seconds: TimeInterval) in manual.advance(by: seconds) })
        let outcome: PushActionOutcome = await run(p)
        XCTAssertEqual(outcome, .notSent(.timeout))
        XCTAssertEqual(stub.requests.count, 1)
        XCTAssertEqual(manual.clock.now(), PushActionTests.delivered.addingTimeInterval(22), "no pause")
    }

    // MARK: keys and notices

    func testRetryKeyComesOnlyFromTheAppsOwnNoticeAndOnlyForTheSameAction() {
        let notice: [AnyHashable: Any] = [PushNotificationCoordinator.noticeKey: true, PushActionKeys.retryKey: ["ACK": "key-ack-0001"]]
        XCTAssertEqual(PushActionKeys.key(userInfo: notice, action: .ack, make: { "new" }), "key-ack-0001")
        XCTAssertEqual(PushActionKeys.key(userInfo: notice, action: .escalate, make: { "new" }), "new")
        XCTAssertEqual(PushActionKeys.key(userInfo: [:], action: .ack, make: { "new" }), "new")
        let remote: [AnyHashable: Any] = [PushActionKeys.retryKey: ["ACK": "key-ack-0001"]]
        XCTAssertEqual(PushActionKeys.key(userInfo: remote, action: .ack, make: { "new" }), "new", "a remote push cannot choose the key")
    }

    func testRetryKeyMustMatchTheIdempotencyKeyContract() {
        XCTAssertTrue(PushActionKeys.isValid("12345678"))
        XCTAssertTrue(PushActionKeys.isValid(String(repeating: "k", count: 64)))
        XCTAssertFalse(PushActionKeys.isValid("1234567"), "shorter than 8")
        XCTAssertFalse(PushActionKeys.isValid(String(repeating: "k", count: 65)), "longer than 64")
        XCTAssertFalse(PushActionKeys.isValid("key with space"))
        XCTAssertFalse(PushActionKeys.isValid("ключ-ключ"))
        let notice: [AnyHashable: Any] = [PushNotificationCoordinator.noticeKey: true, PushActionKeys.retryKey: ["ACK": "short"]]
        XCTAssertEqual(PushActionKeys.key(userInfo: notice, action: .ack, make: { "new" }), "new")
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
        let info: [AnyHashable: Any] = PushNoticeContent.userInfo(failed, action: .ack, key: "key-0001", block: block)
        let data: [String: String]? = info[PushPayloadParser.blockKey] as? [String: String]
        XCTAssertNil(data?["action_token"])
        XCTAssertNil(info[PushActionKeys.retryKey])
        XCTAssertEqual(info[PushNotificationCoordinator.noticeKey] as? Bool, true)
        // Still opens the incident on a tap.
        XCTAssertEqual(PushPayloadParser.parse(info)?.incidentID, PushPayloadTests.incidentID)

        let retry: PushNotice = PushNotice(kind: .failure, title: "t", body: "b", offersRetry: true, keepsToken: true)
        let retryInfo: [AnyHashable: Any] = PushNoticeContent.userInfo(retry, action: .escalate, key: "key-esc-0001", block: block)
        XCTAssertEqual((retryInfo[PushPayloadParser.blockKey] as? [String: String])?["action_token"], PushPayloadTests.token)
        XCTAssertEqual(PushActionKeys.key(userInfo: retryInfo, action: .escalate, make: { "new" }), "key-esc-0001")
    }

    // MARK: session lookup

    private func stored(target: String = "cloud:ru") -> StoredSession {
        let user: SessionUser = SessionUser(id: "u1", email: "a@b.c", name: nil, locale: "ru", timezone: "Europe/Moscow")
        return StoredSession(user: user, tokens: MobileTokens(accessToken: "acc", refreshToken: "ref", expiresIn: 900), savedAt: Date(), serverTarget: target)
    }

    func testSessionLookupFollowsTheSessionManagerRules() {
        XCTAssertEqual(
            PushSessionResolver.resolve(vault: .session(stored()), installed: true, protectedDataAvailable: true),
            .signedIn(baseURL: URL(string: "https://app.dozor.run")!, accessToken: "acc", owner: "cloud:ru|u1")
        )
        XCTAssertEqual(
            PushSessionResolver.resolve(vault: .session(stored()), installed: false, protectedDataAvailable: true),
            .signedOut, "a leftover of an earlier install"
        )
        XCTAssertEqual(PushSessionResolver.resolve(vault: .session(stored(target: "garbage")), installed: true, protectedDataAvailable: true), .signedOut)
        XCTAssertEqual(PushSessionResolver.resolve(vault: SessionVault.ReadResult.none, installed: true, protectedDataAvailable: true), .signedOut)
        XCTAssertEqual(PushSessionResolver.resolve(vault: .unavailable, installed: true, protectedDataAvailable: false), .unavailable)
    }

    func testDeviceOwnerRoundTripsThroughDefaults() throws {
        let defaults: UserDefaults = try XCTUnwrap(UserDefaults(suiteName: "dozor.push.tests." + UUID().uuidString))
        XCTAssertNil(PushSessionResolver.deviceOwner(defaults))
        PushSessionResolver.saveDeviceOwner(PushActionTests.registeredOwner, to: defaults)
        XCTAssertEqual(PushSessionResolver.deviceOwner(defaults), PushActionTests.registeredOwner)
    }
}
