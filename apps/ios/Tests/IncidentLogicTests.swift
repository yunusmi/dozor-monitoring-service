import XCTest
@testable import Dozor

/// Thread-safe recorder for closures that must not capture mutable local variables.
final class Recorder: @unchecked Sendable {
    private let lock: NSLock = NSLock()
    private var items: [String] = []

    func add(_ item: String) {
        lock.lock(); defer { lock.unlock() }
        items.append(item)
    }

    var all: [String] {
        lock.lock(); defer { lock.unlock() }
        return items
    }
}

func makeIncident(
    number: Int = 147,
    severity: Severity = .critical,
    status: IncidentStatus = .triggered,
    startedAt: Date = Date(timeIntervalSince1970: 1_000_000),
    escalateAt: Date? = nil
) -> Incident {
    return Incident(
        id: "inc-" + String(number), number: number, envID: "env", rootCheckID: nil, rootServiceID: nil, severity: severity, status: status,
        title: "payments-api", startedAt: startedAt, ackedAt: nil, ackedBy: nil, resolvedAt: nil, escalated: false,
        lastNotifiedAt: nil, policyID: nil, escalateAt: escalateAt
    )
}

/// One-shot async gate for deterministic ordering in tests (no sleeps).
actor Gate {
    private var isOpen: Bool = false
    private var waiter: CheckedContinuation<Void, Never>?

    func open() {
        isOpen = true
        waiter?.resume()
        waiter = nil
    }

    func wait() async {
        if isOpen { return }
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            waiter = continuation
        }
    }
}

// MARK: slider

final class SlideToConfirmStateTests: XCTestCase {
    func testStartsAtRestAndFollowsTheFingerWithinTheTrack() {
        var slide: SlideToConfirmState = SlideToConfirmState(travel: 200)
        XCTAssertEqual(slide.progress, 0)
        slide.drag(translation: 50)
        XCTAssertEqual(slide.offset, 50)
        XCTAssertEqual(slide.progress, 0.25, accuracy: 0.001)
        slide.drag(translation: -30)
        XCTAssertEqual(slide.offset, 0, "dragging backwards stops at the start")
        slide.drag(translation: 500)
        XCTAssertEqual(slide.offset, 200, "dragging past the end stops at the end")
    }

    func testReleaseBeforeTheThresholdSpringsBackWithoutConfirming() {
        var slide: SlideToConfirmState = SlideToConfirmState(travel: 200)
        slide.drag(translation: 160) // 0.8 < 0.85
        XCTAssertFalse(slide.release())
        XCTAssertEqual(slide.offset, 0)
        XCTAssertFalse(slide.isConfirmed)
    }

    func testReleaseAtTheThresholdConfirmsExactlyOnce() {
        var slide: SlideToConfirmState = SlideToConfirmState(travel: 200)
        slide.drag(translation: 170) // 0.85
        XCTAssertTrue(slide.release())
        XCTAssertTrue(slide.isConfirmed)
        XCTAssertEqual(slide.offset, 200)
        XCTAssertFalse(slide.release(), "a second release must not confirm again")
        slide.drag(translation: 10)
        XCTAssertEqual(slide.offset, 200, "a confirmed slider ignores the finger")
    }

    func testUnmeasuredSliderNeverConfirms() {
        var slide: SlideToConfirmState = SlideToConfirmState()
        slide.drag(translation: 100)
        XCTAssertFalse(slide.release())
        XCTAssertEqual(slide.progress, 0)
    }

    func testResetAllowsAnotherTryAfterAFailedAction() {
        var slide: SlideToConfirmState = SlideToConfirmState(travel: 100)
        slide.drag(translation: 100)
        XCTAssertTrue(slide.release())
        slide.reset()
        XCTAssertFalse(slide.isConfirmed)
        XCTAssertEqual(slide.offset, 0)
        slide.drag(translation: 100)
        XCTAssertTrue(slide.release())
    }

    func testShrinkingTheTrackKeepsTheKnobInside() {
        var slide: SlideToConfirmState = SlideToConfirmState(travel: 300)
        slide.drag(translation: 250)
        slide.setTravel(100)
        XCTAssertEqual(slide.offset, 100)
    }
}

// MARK: countdown and clock

final class EscalationCountdownTests: XCTestCase {
    private let start: Date = Date(timeIntervalSince1970: 2_000_000)

    func testCountsDownFromEscalateAtWithAnInjectedClock() {
        let manual: ManualClock = ManualClock(start)
        let incident: Incident = makeIncident(escalateAt: start.addingTimeInterval(300))
        XCTAssertEqual(EscalationCountdown.state(for: incident, now: manual.clock.now()), .counting(seconds: 300))
        manual.advance(by: 100)
        XCTAssertEqual(EscalationCountdown.state(for: incident, now: manual.clock.now()), .counting(seconds: 200))
        manual.advance(by: 199.4)
        XCTAssertEqual(EscalationCountdown.state(for: incident, now: manual.clock.now()), .counting(seconds: 1), "rounded up: 0:01 until it is over")
        manual.advance(by: 1)
        XCTAssertEqual(EscalationCountdown.state(for: incident, now: manual.clock.now()), .due)
    }

    func testNoTimerWhenAcknowledgedResolvedOrWithoutEscalateAt() {
        let at: Date = start.addingTimeInterval(300)
        XCTAssertEqual(EscalationCountdown.state(for: makeIncident(status: .acknowledged, escalateAt: at), now: start), .none)
        XCTAssertEqual(EscalationCountdown.state(for: makeIncident(status: .resolved, escalateAt: at), now: start), .none)
        XCTAssertEqual(EscalationCountdown.state(for: makeIncident(escalateAt: nil), now: start), .none)
    }

    func testClockText() {
        XCTAssertEqual(EscalationCountdown.clockText(seconds: 272), "4:32")
        XCTAssertEqual(EscalationCountdown.clockText(seconds: 5), "0:05")
        XCTAssertEqual(EscalationCountdown.clockText(seconds: 4500), "75:00")
        XCTAssertEqual(EscalationCountdown.clockText(seconds: -3), "0:00")
    }

    func testQueuedAckStopsTheCountdownLocally() {
        let incident: Incident = makeIncident(escalateAt: start.addingTimeInterval(300))
        let queued: QueuedAction = QueuedAction(id: "k1", kind: .ack, incidentID: incident.id, noteText: nil, createdAt: start)
        let shown: Incident = incident.applying([queued], userID: "me")
        XCTAssertEqual(shown.status, .acknowledged)
        XCTAssertEqual(shown.ackedBy, "me", "a queued ack reads as taken by the current user")
        XCTAssertEqual(EscalationCountdown.state(for: shown, now: start), .none)
    }

    func testQueuedEscalateWorksOnAnAcknowledgedIncident() {
        let incident: Incident = makeIncident(status: .acknowledged)
        let queued: QueuedAction = QueuedAction(id: "k1", kind: .escalate, incidentID: incident.id, noteText: nil, createdAt: start)
        let shown: Incident = incident.applying([queued], userID: "me")
        XCTAssertTrue(shown.escalated)
        XCTAssertEqual(shown.status, .acknowledged)
        XCTAssertEqual(shown.escalationLevel, incident.escalationLevel + 1, "the view shows the level one higher")
    }

    func testQueuedActionsOfOtherIncidentsAreIgnored() {
        let incident: Incident = makeIncident()
        let queued: QueuedAction = QueuedAction(id: "k1", kind: .resolve, incidentID: "other", noteText: nil, createdAt: start)
        XCTAssertEqual(incident.applying([queued], userID: "me"), incident)
    }

    func testShortDurationAndClockTime() {
        XCTAssertEqual(IncidentFormat.shortDuration(seconds: 30), L10n.string("time.lessThanMinute"))
        XCTAssertEqual(IncidentFormat.shortDuration(seconds: 14 * 60), L10n.format("time.minutes", 14))
        XCTAssertEqual(IncidentFormat.shortDuration(seconds: 9 * 3600), L10n.format("time.hours", 9))
        XCTAssertEqual(IncidentFormat.shortDuration(seconds: 3 * 86_400), L10n.format("time.days", 3))
        let utc: TimeZone = TimeZone(identifier: "UTC")!
        XCTAssertEqual(IncidentFormat.clockTime(Date(timeIntervalSince1970: 3 * 3600 + 12 * 60), timeZone: utc), "03:12")
    }
}

// MARK: offline queue

final class OfflineQueueTests: XCTestCase {
    private let t0: Date = Date(timeIntervalSince1970: 3_000_000)

    func testEnqueueKeepsTheKeyItWasTriedWith() async throws {
        let queue: OfflineActionQueue = OfflineActionQueue(store: InMemoryQueueStore())
        let action: QueuedAction = try await queue.enqueue(kind: .ack, incidentID: "a", key: "first-try-key", now: t0)
        XCTAssertEqual(action.id, "first-try-key")
        let stored: [QueuedAction] = await queue.pending
        XCTAssertEqual(stored.map { $0.id }, ["first-try-key"])
    }

    func testRepeatedAckForTheSameIncidentIsOneActionWithOneKey() async throws {
        let queue: OfflineActionQueue = OfflineActionQueue(store: InMemoryQueueStore())
        let first: QueuedAction = try await queue.enqueue(kind: .ack, incidentID: "a", key: "k1", now: t0)
        let second: QueuedAction = try await queue.enqueue(kind: .ack, incidentID: "a", key: "k2", now: t0)
        XCTAssertEqual(first, second)
        let count: Int = await queue.count
        XCTAssertEqual(count, 1)
        _ = try await queue.enqueue(kind: .ack, incidentID: "b", now: t0)
        let total: Int = await queue.count
        XCTAssertEqual(total, 2)
    }

    func testSameKeyIsTheSameActionButEscalationsAndNotesAreNeverMerged() async throws {
        let queue: OfflineActionQueue = OfflineActionQueue(store: InMemoryQueueStore())
        let once: QueuedAction = try await queue.enqueue(kind: .escalate, incidentID: "a", key: "k1", now: t0)
        let again: QueuedAction = try await queue.enqueue(kind: .escalate, incidentID: "a", key: "k1", now: t0)
        XCTAssertEqual(once, again, "a retry of the same action (same key) is not a second action")
        _ = try await queue.enqueue(kind: .escalate, incidentID: "a", key: "k2", now: t0)
        _ = try await queue.enqueue(kind: .note, incidentID: "a", noteText: "same", key: "n1", now: t0)
        _ = try await queue.enqueue(kind: .note, incidentID: "a", noteText: "same", key: "n2", now: t0)
        let total: Int = await queue.count
        XCTAssertEqual(total, 4, "manual escalations (Q-40) and identical notes stay separate")
    }

    func testQueueIsBounded() async throws {
        let queue: OfflineActionQueue = OfflineActionQueue(store: InMemoryQueueStore(), capacity: 3)
        for index in 0..<3 {
            _ = try await queue.enqueue(kind: .ack, incidentID: "i" + String(index), now: t0)
        }
        do {
            _ = try await queue.enqueue(kind: .ack, incidentID: "i3", now: t0)
            XCTFail("the fourth action must be refused")
        } catch {
            XCTAssertEqual(error as? OfflineQueueError, .full)
        }
        let ids: [String] = await queue.pending.map { $0.incidentID }
        XCTAssertEqual(ids, ["i0", "i1", "i2"], "nothing already queued is dropped")
    }

    func testOversizedStoredQueueIsCutToTheBound() async {
        let many: [QueuedAction] = (0..<10).map { (n: Int) -> QueuedAction in
            QueuedAction(id: "k" + String(n), kind: .ack, incidentID: "i" + String(n), noteText: nil, createdAt: Date(timeIntervalSince1970: 1))
        }
        let queue: OfflineActionQueue = OfflineActionQueue(store: InMemoryQueueStore(many), capacity: 4)
        let count: Int = await queue.count
        XCTAssertEqual(count, 4)
    }

    func testNoteIsValidated() async {
        let queue: OfflineActionQueue = OfflineActionQueue(store: InMemoryQueueStore())
        do {
            _ = try await queue.enqueue(kind: .note, incidentID: "a", noteText: "   ", now: t0)
            XCTFail("empty note")
        } catch {
            XCTAssertEqual(error as? OfflineQueueError, .emptyNote)
        }
        do {
            _ = try await queue.enqueue(kind: .note, incidentID: "a", noteText: String(repeating: "x", count: IncidentLimits.maxNoteLength + 1), now: t0)
            XCTFail("note too long")
        } catch {
            XCTAssertEqual(error as? OfflineQueueError, .noteTooLong)
        }
    }

    func testActionIsDroppedAfterTheAttemptLimitOfServerFailuresAndTheQueueMovesOn() async throws {
        let queue: OfflineActionQueue = OfflineActionQueue(store: InMemoryQueueStore(), attemptLimit: 3)
        _ = try await queue.enqueue(kind: .ack, incidentID: "a", key: "stuck", now: t0)
        _ = try await queue.enqueue(kind: .ack, incidentID: "b", key: "fine", now: t0)
        let alwaysFails: @Sendable (QueuedAction) async throws -> Void = { (action: QueuedAction) async throws -> Void in
            if action.id == "stuck" { throw APIError.server(status: 503, code: "unavailable", message: "", field: nil) }
        }
        let first: QueueFlushResult = await queue.flush(send: alwaysFails)
        XCTAssertEqual(first.remaining, 2)
        let second: QueueFlushResult = await queue.flush(send: alwaysFails)
        XCTAssertEqual(second.remaining, 2)
        let third: QueueFlushResult = await queue.flush(send: alwaysFails)
        XCTAssertEqual(third.rejected.map { $0.id }, ["stuck"], "the third failure drops it")
        XCTAssertEqual(third.sent, 1, "and the action behind it is sent in the same flush")
        XCTAssertEqual(third.remaining, 0)
    }

    func testRepeatedOfflineFailuresNeverDropAnAction() async throws {
        let queue: OfflineActionQueue = OfflineActionQueue(store: InMemoryQueueStore(), attemptLimit: 3)
        _ = try await queue.enqueue(kind: .ack, incidentID: "a", key: "k", now: t0)
        for error in [APIError.offline, APIError.transport, APIError.timeout, APIError.cancelled] {
            for _ in 0..<6 {
                let result: QueueFlushResult = await queue.flush(now: t0, send: { (_: QueuedAction) async throws -> Void in throw error })
                XCTAssertTrue(result.rejected.isEmpty)
                XCTAssertEqual(result.remaining, 1)
            }
        }
        let kept: [QueuedAction] = await queue.pending
        XCTAssertEqual(kept.first?.attempts, 0, "no connection says nothing about the action")
    }

    func testTimeoutsCountTowardAMoreGenerousSeparateCap() async throws {
        let queue: OfflineActionQueue = OfflineActionQueue(store: InMemoryQueueStore(), attemptLimit: 2, timeoutLimit: 4)
        _ = try await queue.enqueue(kind: .ack, incidentID: "a", key: "k", now: t0)
        for _ in 0..<3 {
            let result: QueueFlushResult = await queue.flush(now: t0, countsTimeouts: true, send: { (_: QueuedAction) async throws -> Void in throw APIError.timeout })
            XCTAssertEqual(result.remaining, 1, "more tolerant than the server-failure cap of 2")
        }
        let last: QueueFlushResult = await queue.flush(now: t0, countsTimeouts: true, send: { (_: QueuedAction) async throws -> Void in throw APIError.timeout })
        XCTAssertEqual(last.rejected.count, 1, "the fourth timeout reaches the cap")
    }

    func testTimeoutsDoNotCountWhileTheNetworkIsDown() async throws {
        let queue: OfflineActionQueue = OfflineActionQueue(store: InMemoryQueueStore(), attemptLimit: 2, timeoutLimit: 2)
        _ = try await queue.enqueue(kind: .ack, incidentID: "a", key: "k", now: t0)
        for _ in 0..<5 {
            let result: QueueFlushResult = await queue.flush(now: t0, countsTimeouts: false, send: { (_: QueuedAction) async throws -> Void in throw APIError.timeout })
            XCTAssertEqual(result.remaining, 1)
        }
    }

    func testRateLimitAnd408CountAsAttempts() async throws {
        let queue: OfflineActionQueue = OfflineActionQueue(store: InMemoryQueueStore(), attemptLimit: 2)
        _ = try await queue.enqueue(kind: .ack, incidentID: "a", key: "k", now: t0)
        let first: QueueFlushResult = await queue.flush(now: t0, send: { (_: QueuedAction) async throws -> Void in throw APIError.rateLimited(retryAfter: 1) })
        XCTAssertEqual(first.remaining, 1)
        let second: QueueFlushResult = await queue.flush(now: t0, send: { (_: QueuedAction) async throws -> Void in throw APIError.rateLimited(retryAfter: 1) })
        XCTAssertEqual(second.rejected.count, 1)
    }

    func testOldActionsAreDroppedByAge() async throws {
        let queue: OfflineActionQueue = OfflineActionQueue(store: InMemoryQueueStore(), maxAge: 3600)
        _ = try await queue.enqueue(kind: .ack, incidentID: "old", key: "k-old", now: t0)
        _ = try await queue.enqueue(kind: .ack, incidentID: "new", key: "k-new", now: t0.addingTimeInterval(3000))
        let seen: Recorder = Recorder()
        let result: QueueFlushResult = await queue.flush(now: t0.addingTimeInterval(3700), send: { (action: QueuedAction) async throws -> Void in
            seen.add(action.id)
        })
        XCTAssertEqual(result.rejected.map { $0.id }, ["k-old"])
        XCTAssertEqual(seen.all, ["k-new"])
    }

    func testFlushInFlightWhenTheSessionEndsNeverWritesBack() async throws {
        let store: InMemoryQueueStore = InMemoryQueueStore()
        let queue: OfflineActionQueue = OfflineActionQueue(store: store)
        _ = try await queue.enqueue(kind: .ack, incidentID: "a", key: "k", now: t0)
        let entered: Gate = Gate()
        let release: Gate = Gate()
        async let flushed: QueueFlushResult = queue.flush(send: { (_: QueuedAction) async throws -> Void in
            await entered.open()
            await release.wait()
        })
        await entered.wait() // the send is in the air
        await queue.close() // sign-out
        await release.open()
        _ = await flushed
        XCTAssertTrue(store.load().isEmpty, "the late remove must not write the file again")
        let left: Int = await queue.count
        XCTAssertEqual(left, 0)
        do {
            _ = try await queue.enqueue(kind: .ack, incidentID: "b", now: t0)
            XCTFail("a closed queue accepts nothing")
        } catch {
            XCTAssertEqual(error as? OfflineQueueError, .closed)
        }
        XCTAssertTrue(store.load().isEmpty)
    }

    func testQueueFileWrittenByAnOlderBuildWithoutAttemptsStillLoads() throws {
        let url: URL = tempURL()
        defer { try? FileManager.default.removeItem(at: url) }
        let old: String = "{\"owner\":\"o\",\"actions\":[{\"id\":\"k1\",\"kind\":\"ack\",\"incidentID\":\"a\",\"createdAt\":1700000000}]}"
        try Data(old.utf8).write(to: url)
        let loaded: [QueuedAction] = FileQueueStore(url: url, owner: "o").load()
        XCTAssertEqual(loaded.count, 1)
        XCTAssertEqual(loaded.first?.attempts, 0)
        XCTAssertNil(loaded.first?.noteText)
    }

    func testFlushSendsInOrderWithTheStoredKeysAndEmptiesTheQueue() async throws {
        let queue: OfflineActionQueue = OfflineActionQueue(store: InMemoryQueueStore())
        _ = try await queue.enqueue(kind: .ack, incidentID: "a", key: "k-a", now: t0)
        _ = try await queue.enqueue(kind: .note, incidentID: "a", noteText: "looking", key: "k-n", now: t0)
        _ = try await queue.enqueue(kind: .resolve, incidentID: "a", key: "k-r", now: t0)
        let seen: Recorder = Recorder()
        let result: QueueFlushResult = await queue.flush(send: { (action: QueuedAction) async throws -> Void in
            seen.add(action.kind.rawValue + ":" + action.id)
        })
        XCTAssertEqual(seen.all, ["ack:k-a", "note:k-n", "resolve:k-r"])
        XCTAssertEqual(result.sent, 3)
        XCTAssertEqual(result.remaining, 0)
    }

    func testFlushStopsAtTheFirstRetryableFailureAndKeepsTheKeyForTheNextTry() async throws {
        let queue: OfflineActionQueue = OfflineActionQueue(store: InMemoryQueueStore())
        _ = try await queue.enqueue(kind: .ack, incidentID: "a", key: "k-a", now: t0)
        _ = try await queue.enqueue(kind: .escalate, incidentID: "a", key: "k-e", now: t0)
        let seen: Recorder = Recorder()
        let failed: QueueFlushResult = await queue.flush(send: { (action: QueuedAction) async throws -> Void in
            seen.add(action.id)
            throw APIError.offline
        })
        XCTAssertEqual(seen.all, ["k-a"], "order is kept: nothing is sent past the stuck action")
        XCTAssertEqual(failed.remaining, 2)
        let retry: Recorder = Recorder()
        let ok: QueueFlushResult = await queue.flush(send: { (action: QueuedAction) async throws -> Void in
            retry.add(action.id)
        })
        XCTAssertEqual(retry.all, ["k-a", "k-e"], "the retry uses the same keys")
        XCTAssertEqual(ok.sent, 2)
    }

    func test5xxAnd429AreRetryable() async throws {
        for error in [APIError.server(status: 503, code: "unavailable", message: "", field: nil), APIError.rateLimited(retryAfter: 5), APIError.timeout] {
            let queue: OfflineActionQueue = OfflineActionQueue(store: InMemoryQueueStore())
            _ = try await queue.enqueue(kind: .ack, incidentID: "a", now: t0)
            let result: QueueFlushResult = await queue.flush(send: { (_: QueuedAction) async throws -> Void in throw error })
            XCTAssertEqual(result.remaining, 1)
            XCTAssertTrue(result.rejected.isEmpty)
        }
    }

    func testDefiniteClientErrorDropsTheActionAndContinues() async throws {
        let queue: OfflineActionQueue = OfflineActionQueue(store: InMemoryQueueStore())
        _ = try await queue.enqueue(kind: .ack, incidentID: "a", key: "k-a", now: t0)
        _ = try await queue.enqueue(kind: .ack, incidentID: "b", key: "k-b", now: t0)
        let conflict: APIError = APIError.server(status: 409, code: "conflict", message: "", field: nil)
        let result: QueueFlushResult = await queue.flush(send: { (action: QueuedAction) async throws -> Void in
            if action.incidentID == "a" { throw conflict }
        })
        XCTAssertEqual(result.rejected.map { $0.id }, ["k-a"])
        XCTAssertEqual(result.sent, 1)
        XCTAssertEqual(result.remaining, 0)
    }

    func testExpiredSessionKeepsTheQueue() async throws {
        let queue: OfflineActionQueue = OfflineActionQueue(store: InMemoryQueueStore())
        _ = try await queue.enqueue(kind: .ack, incidentID: "a", now: t0)
        let result: QueueFlushResult = await queue.flush(send: { (_: QueuedAction) async throws -> Void in throw APIError.unauthenticated })
        XCTAssertEqual(result.remaining, 1)
        XCTAssertTrue(result.rejected.isEmpty)
    }

    func testQueueSurvivesARestartThroughTheStore() async throws {
        let store: InMemoryQueueStore = InMemoryQueueStore()
        let first: OfflineActionQueue = OfflineActionQueue(store: store)
        _ = try await first.enqueue(kind: .escalate, incidentID: "a", key: "k-e", now: t0)
        let second: OfflineActionQueue = OfflineActionQueue(store: store)
        let pending: [QueuedAction] = await second.pending
        XCTAssertEqual(pending.map { $0.id }, ["k-e"])
    }

    func testClearEmptiesTheStore() async throws {
        let store: InMemoryQueueStore = InMemoryQueueStore()
        let queue: OfflineActionQueue = OfflineActionQueue(store: store)
        _ = try await queue.enqueue(kind: .ack, incidentID: "a", now: t0)
        await queue.close()
        XCTAssertTrue(store.load().isEmpty)
    }

    private func tempURL() -> URL {
        return FileManager.default.temporaryDirectory.appendingPathComponent("dozor-queue-" + UUID().uuidString + ".json")
    }

    func testFileStoreRoundTripAndDamagedFile() throws {
        let url: URL = tempURL()
        defer { try? FileManager.default.removeItem(at: url) }
        let store: FileQueueStore = FileQueueStore(url: url, owner: "cloud:ru|u1")
        XCTAssertTrue(store.load().isEmpty)
        let action: QueuedAction = QueuedAction(id: "k1", kind: .note, incidentID: "a", noteText: "hello", createdAt: Date(timeIntervalSince1970: 1_700_000_000), attempts: 2)
        store.save([action])
        XCTAssertEqual(store.load(), [action])
        try Data("not json".utf8).write(to: url)
        XCTAssertTrue(store.load().isEmpty, "a damaged file reads as an empty queue")
        store.save([action])
        store.clear()
        XCTAssertTrue(store.load().isEmpty)
    }

    func testAFileOfAnotherOwnerReadsAsEmpty() {
        let url: URL = tempURL()
        defer { try? FileManager.default.removeItem(at: url) }
        let action: QueuedAction = QueuedAction(id: "k1", kind: .ack, incidentID: "a", noteText: nil, createdAt: Date(timeIntervalSince1970: 1))
        FileQueueStore(url: url, owner: "cloud:ru|user-1").save([action])
        XCTAssertTrue(FileQueueStore(url: url, owner: "cloud:ru|user-2").load().isEmpty, "another user must not see or send it")
        XCTAssertTrue(FileQueueStore(url: url, owner: "cloud:eu|user-1").load().isEmpty, "nor the same user on another server")
        XCTAssertEqual(FileQueueStore(url: url, owner: "cloud:ru|user-1").load(), [action])
    }

    func testFileNameIsHashedFromTheOwner() {
        let a: URL = FileQueueStore.fileURL(owner: "cloud:ru|user-1")
        let b: URL = FileQueueStore.fileURL(owner: "cloud:ru|user-2")
        XCTAssertNotEqual(a, b)
        XCTAssertFalse(a.lastPathComponent.contains("user-1"))
    }

    func testFileStoreWritesWithProtectionUntilFirstUserAuthentication() throws {
        XCTAssertTrue(FileQueueStore.writeOptions.contains(.completeFileProtectionUntilFirstUserAuthentication))
        XCTAssertTrue(FileQueueStore.writeOptions.contains(.atomic))
        let url: URL = tempURL()
        defer { try? FileManager.default.removeItem(at: url) }
        FileQueueStore(url: url, owner: "o").save([QueuedAction(id: "k", kind: .ack, incidentID: "a", noteText: nil, createdAt: Date())])
        XCTAssertTrue(FileManager.default.fileExists(atPath: url.path))
        // The simulator may report no protection class; when it reports one, it must be this one.
        let attributes: [FileAttributeKey: Any] = try FileManager.default.attributesOfItem(atPath: url.path)
        if let protection: FileProtectionType = attributes[.protectionKey] as? FileProtectionType {
            XCTAssertEqual(protection, FileProtectionType.completeUntilFirstUserAuthentication)
        }
    }

    func testFileIsExcludedFromBackup() throws {
        let url: URL = tempURL()
        defer { try? FileManager.default.removeItem(at: url) }
        FileQueueStore(url: url, owner: "o").save([QueuedAction(id: "k", kind: .ack, incidentID: "a", noteText: nil, createdAt: Date())])
        let values: URLResourceValues = try url.resourceValues(forKeys: [.isExcludedFromBackupKey])
        XCTAssertEqual(values.isExcludedFromBackup, true)
    }

    func testRetryClassification() {
        XCTAssertTrue(APIError.offline.isRetryable)
        XCTAssertTrue(APIError.server(status: 500, code: "internal", message: "", field: nil).isRetryable)
        XCTAssertTrue(APIError.server(status: 408, code: "x", message: "", field: nil).isRetryable)
        XCTAssertFalse(APIError.server(status: 409, code: "conflict", message: "", field: nil).isRetryable)
        XCTAssertFalse(APIError.server(status: 422, code: "validation_failed", message: "", field: nil).isRetryable)
        XCTAssertFalse(APIError.unauthenticated.isRetryable)
        XCTAssertFalse(APIError.invalidResponse.isRetryable, "an unreadable 2xx is never queued")
        XCTAssertFalse(APIError.responseTooLarge.isRetryable)
        XCTAssertTrue(APIError.server(status: 422, code: "x", message: "", field: nil).isDefiniteClientError)
        XCTAssertFalse(APIError.server(status: 429, code: "x", message: "", field: nil).isDefiniteClientError)
    }
}
