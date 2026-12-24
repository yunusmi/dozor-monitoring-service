import XCTest
@testable import Dozor

/// Deterministic keys for the store (no captured mutable variable).
final class KeyCounter: @unchecked Sendable {
    private let lock: NSLock = NSLock()
    private var value: Int = 0

    func next() -> String {
        lock.lock(); defer { lock.unlock() }
        value += 1
        return "key-" + String(value)
    }
}

@MainActor
final class IncidentsStoreTests: XCTestCase {
    private let frozen: Date = Date(timeIntervalSince1970: 1_796_000_000)

    private func freshDefaults() -> UserDefaults {
        return UserDefaults(suiteName: "dev.dozor.tests." + UUID().uuidString)!
    }

    private func makeStore(_ fake: FakeDozorSource, queue: OfflineActionQueue? = nil, counter: KeyCounter = KeyCounter(), defaults: UserDefaults? = nil) -> IncidentsStore {
        let actual: OfflineActionQueue = queue ?? OfflineActionQueue(store: InMemoryQueueStore())
        return IncidentsStore(
            source: fake,
            queue: actual,
            userID: FakeDozorSource.demoUserID,
            timeZone: TimeZone(identifier: "UTC")!,
            clock: DozorClock.fixed(frozen),
            makeKey: { counter.next() },
            owner: "test-owner",
            defaults: defaults ?? freshDefaults()
        )
    }

    func testRefreshLoadsTheListAndPicksTheCriticalAlert() async {
        let store: IncidentsStore = makeStore(FakeDozorSource())
        await store.refresh()
        XCTAssertEqual(store.incidents.count, 4)
        XCTAssertEqual(store.openCount, 2)
        XCTAssertEqual(store.alertIncident?.id, FakeDozorSource.criticalIncidentID)
        XCTAssertEqual(store.visibleIncidents.count, 2)
        store.filter = .all
        XCTAssertEqual(store.visibleIncidents.count, 4)
        store.filter = .mine
        XCTAssertEqual(store.visibleIncidents.map { $0.number }, [144])
    }

    func testAckOnlineClosesTheAlert() async {
        let store: IncidentsStore = makeStore(FakeDozorSource())
        await store.refresh()
        let result: IncidentsStore.ActionResult = await store.perform(.ack, incidentID: FakeDozorSource.criticalIncidentID)
        XCTAssertEqual(result, .done)
        XCTAssertNil(store.alertIncident)
        XCTAssertEqual(store.incidents.first?.status, .acknowledged)
    }

    func testOfflineAckIsQueuedWithTheKeyOfTheFirstTryAndSentLaterOnce() async {
        let fake: FakeDozorSource = FakeDozorSource()
        let store: IncidentsStore = makeStore(fake)
        await store.refresh()
        await fake.setNextError(.offline)
        let result: IncidentsStore.ActionResult = await store.perform(.ack, incidentID: FakeDozorSource.criticalIncidentID)
        XCTAssertEqual(result, .queued)
        XCTAssertEqual(store.pending.count, 1)
        XCTAssertEqual(store.displayedIncidents.first?.status, .acknowledged, "shown as taken at once")
        XCTAssertNil(store.alertIncident, "a queued ack counts as taken")
        XCTAssertEqual(store.pending.first?.id, "key-1")

        await store.refresh() // network is back: flush, then reload
        XCTAssertTrue(store.pending.isEmpty)
        XCTAssertEqual(store.incidents.first?.status, .acknowledged)
        let keys: [String] = await fake.keys
        XCTAssertEqual(keys.filter { $0 == "key-1" }.count, 2, "the resend carries the same Idempotency-Key as the first try")
        let detail: IncidentDetail? = try? await fake.incident(id: FakeDozorSource.criticalIncidentID)
        XCTAssertEqual(detail?.events.filter { $0.type == "acked" }.count, 1)
    }

    func testRepeatedAckWhileQueuedDoesNotCreateASecondAction() async {
        let fake: FakeDozorSource = FakeDozorSource()
        let store: IncidentsStore = makeStore(fake)
        await store.refresh()
        await fake.setNextError(.offline)
        _ = await store.perform(.ack, incidentID: FakeDozorSource.criticalIncidentID)
        await fake.setNextError(.offline)
        _ = await store.perform(.ack, incidentID: FakeDozorSource.criticalIncidentID)
        XCTAssertEqual(store.pending.count, 1)
    }

    func testNewActionGoesBehindQueuedOnesOfTheSameIncident() async {
        let fake: FakeDozorSource = FakeDozorSource()
        let store: IncidentsStore = makeStore(fake)
        await store.refresh()
        await fake.setNextError(.offline)
        _ = await store.perform(.ack, incidentID: FakeDozorSource.criticalIncidentID)
        // The network is back, but the ack is still queued: the escalate must not overtake it.
        let result: IncidentsStore.ActionResult = await store.perform(.escalate, incidentID: FakeDozorSource.criticalIncidentID)
        XCTAssertEqual(result, .done, "the queue was flushed in order and the list refreshed")
        let calls: [String] = await fake.calls.filter { $0 == "ackIncident" || $0 == "escalateIncident" }
        XCTAssertEqual(calls, ["ackIncident", "ackIncident", "escalateIncident"])
        XCTAssertTrue(store.pending.isEmpty)
        XCTAssertEqual(store.incidents.first?.escalated, true)
    }

    func testEscalateLevelReachesTheQueueAndItsReplay() async {
        let fake: FakeDozorSource = FakeDozorSource()
        let store: IncidentsStore = makeStore(fake)
        await store.refresh()
        let id: String = FakeDozorSource.criticalIncidentID
        await fake.setNextError(.offline)
        let result: IncidentsStore.ActionResult = await store.perform(.escalate, incidentID: id)
        XCTAssertEqual(result, .queued)
        XCTAssertEqual(store.pending.first?.expectLevel, 0)
        await store.refresh() // replay
        XCTAssertTrue(store.pending.isEmpty)
        let level: Int? = store.incidents.first(where: { (item: Incident) -> Bool in item.id == id })?.escalationLevel
        XCTAssertEqual(level, 1)
    }

    func testTwoOfflineEscalationsCarryTheConfirmedLevelAndPageOnce() async {
        let fake: FakeDozorSource = FakeDozorSource()
        let store: IncidentsStore = makeStore(fake)
        await store.refresh()
        let id: String = FakeDozorSource.criticalIncidentID
        await fake.setNextError(.offline)
        _ = await store.perform(.escalate, incidentID: id)
        await fake.setNextError(.offline)
        _ = await store.perform(.escalate, incidentID: id)
        XCTAssertEqual(store.pending.map { $0.expectLevel }, [0, 0], "the optimistic view is one higher, the queued level is the confirmed one")
        let shown: Incident? = store.displayedIncidents.first(where: { (item: Incident) -> Bool in item.id == id })
        XCTAssertEqual(shown?.escalationLevel, 2)
        await store.refresh() // replay: the second one is stale
        XCTAssertTrue(store.pending.isEmpty)
        let level: Int? = store.incidents.first(where: { (item: Incident) -> Bool in item.id == id })?.escalationLevel
        XCTAssertEqual(level, 1)
    }

    func testOnlyEscalationsKeepAnExpectedLevelInTheQueue() async throws {
        let queue: OfflineActionQueue = OfflineActionQueue(store: InMemoryQueueStore())
        let note: QueuedAction = try await queue.enqueue(kind: .note, incidentID: "a", noteText: "hi", key: "k-n", expectLevel: 3, now: frozen)
        XCTAssertNil(note.expectLevel)
        let ack: QueuedAction = try await queue.enqueue(kind: .ack, incidentID: "a", key: "k-a", expectLevel: 3, now: frozen)
        XCTAssertNil(ack.expectLevel)
        let escalate: QueuedAction = try await queue.enqueue(kind: .escalate, incidentID: "a", key: "k-e", expectLevel: 3, now: frozen)
        XCTAssertEqual(escalate.expectLevel, 3)
    }

    func testRejectedQueuedActionsReachTheUser() async {
        let fake: FakeDozorSource = FakeDozorSource()
        let store: IncidentsStore = makeStore(fake)
        await store.refresh()
        await fake.setNextError(.offline)
        _ = await store.perform(.note, incidentID: FakeDozorSource.resolvedIncidentID, note: "lost words")
        XCTAssertEqual(store.pending.count, 1)
        // The server refuses it for good when the queue is sent.
        await fake.setNextError(APIError.server(status: 409, code: "conflict", message: "", field: nil))
        await store.refresh()
        XCTAssertTrue(store.pending.isEmpty)
        let notice: String = store.queueNotice ?? ""
        XCTAssertTrue(notice.contains("1"))
        XCTAssertTrue(notice.contains("lost words"), "the text of a lost note is given back")
        store.queueNotice = nil
        XCTAssertNil(store.queueNotice)
    }

    func testRejectedFifoActionIsNotDone() async {
        let fake: FakeDozorSource = FakeDozorSource()
        let store: IncidentsStore = makeStore(fake)
        await store.refresh()
        await fake.setNextError(.offline)
        _ = await store.perform(.ack, incidentID: FakeDozorSource.warningIncidentID)
        // Behind the queued ack: the flush sends the ack, then the server refuses the note for good.
        await fake.setNextErrorAfter(calls: 1, APIError.server(status: 422, code: "validation_failed", message: "", field: nil))
        let result: IncidentsStore.ActionResult = await store.perform(.note, incidentID: FakeDozorSource.warningIncidentID, note: "kept text")
        XCTAssertEqual(result, .failed("incident.queue.rejectedOne"))
        XCTAssertTrue((store.queueNotice ?? "").contains("kept text"))
    }

    func testConflictOnTakeReloadsTheList() async {
        let fake: FakeDozorSource = FakeDozorSource()
        let store: IncidentsStore = makeStore(fake)
        await store.refresh()
        // Someone resolved it meanwhile.
        _ = try? await fake.resolveIncident(id: FakeDozorSource.criticalIncidentID, idempotencyKey: "other-person")
        let result: IncidentsStore.ActionResult = await store.perform(.escalate, incidentID: FakeDozorSource.criticalIncidentID)
        XCTAssertEqual(result, .failed("error.conflict"))
        XCTAssertEqual(store.incidents.first?.status, .resolved, "the list was reloaded after the 409")
        XCTAssertNil(store.alertIncident)
    }

    func testUnreadableAnswerIsNotQueued() async {
        let fake: FakeDozorSource = FakeDozorSource()
        let store: IncidentsStore = makeStore(fake)
        await store.refresh()
        await fake.setNextError(.invalidResponse)
        let result: IncidentsStore.ActionResult = await store.perform(.ack, incidentID: FakeDozorSource.criticalIncidentID)
        XCTAssertEqual(result, .failed("error.generic"))
        XCTAssertTrue(store.pending.isEmpty)
    }

    func testDismissedAlertsAreRememberedAcrossLaunches() async {
        let defaults: UserDefaults = freshDefaults()
        let first: IncidentsStore = makeStore(FakeDozorSource(), defaults: defaults)
        await first.refresh()
        XCTAssertNotNil(first.alertIncident)
        first.dismissAlert()
        let relaunched: IncidentsStore = makeStore(FakeDozorSource(), defaults: defaults)
        await relaunched.refresh()
        XCTAssertNil(relaunched.alertIncident)
    }

    func testStaleListIsMarkedWithItsTime() async {
        let fake: FakeDozorSource = FakeDozorSource()
        let store: IncidentsStore = makeStore(fake)
        await store.refresh()
        XCTAssertEqual(store.lastLoadedAt, frozen)
        XCTAssertFalse(store.isStale)
        await fake.setNextError(.offline)
        await store.refresh()
        XCTAssertTrue(store.isStale)
        await store.refresh()
        XCTAssertFalse(store.isStale)
    }

    func testFlushGenerationGrowsWhenQueuedActionsWereSent() async {
        let fake: FakeDozorSource = FakeDozorSource()
        let store: IncidentsStore = makeStore(fake)
        await store.refresh()
        let before: Int = store.flushGeneration
        await fake.setNextError(.offline)
        _ = await store.perform(.note, incidentID: FakeDozorSource.criticalIncidentID, note: "hello")
        await store.refresh()
        XCTAssertEqual(store.flushGeneration, before + 1)
    }

    func testFullQueueRefusesTheActionWithAMessage() async {
        let fake: FakeDozorSource = FakeDozorSource()
        let store: IncidentsStore = makeStore(fake, queue: OfflineActionQueue(store: InMemoryQueueStore(), capacity: 1))
        await store.refresh()
        await fake.setNextError(.offline)
        let first: IncidentsStore.ActionResult = await store.perform(.ack, incidentID: FakeDozorSource.criticalIncidentID)
        XCTAssertEqual(first, .queued)
        await fake.setNextError(.offline)
        let second: IncidentsStore.ActionResult = await store.perform(.ack, incidentID: FakeDozorSource.warningIncidentID)
        XCTAssertEqual(second, .failed("incident.queue.full"))
        XCTAssertEqual(store.pending.count, 1)
    }

    func testEscalateWorksAfterTheIncidentWasTaken() async {
        let store: IncidentsStore = makeStore(FakeDozorSource())
        await store.refresh()
        _ = await store.perform(.ack, incidentID: FakeDozorSource.criticalIncidentID)
        let result: IncidentsStore.ActionResult = await store.perform(.escalate, incidentID: FakeDozorSource.criticalIncidentID)
        XCTAssertEqual(result, .done)
        XCTAssertEqual(store.incidents.first?.escalated, true)
        XCTAssertEqual(store.incidents.first?.status, .acknowledged)
    }

    func testKeyIsKeptAfterAnUncertainFailureAndDroppedAfterADefiniteOne() async {
        let fake: FakeDozorSource = FakeDozorSource()
        let store: IncidentsStore = makeStore(fake)
        await store.refresh()
        // cancelled: not queued, not a definite answer -> the next try reuses the key
        await fake.setNextError(.cancelled)
        _ = await store.perform(.resolve, incidentID: FakeDozorSource.warningIncidentID)
        await fake.setNextError(APIError.server(status: 422, code: "validation_failed", message: "", field: nil))
        _ = await store.perform(.resolve, incidentID: FakeDozorSource.warningIncidentID)
        _ = await store.perform(.resolve, incidentID: FakeDozorSource.warningIncidentID)
        let keys: [String] = await fake.keys.filter { $0.hasPrefix("key-") }
        XCTAssertEqual(keys.count, 3)
        XCTAssertEqual(keys[0], keys[1], "retry of the same action reuses the key")
        XCTAssertNotEqual(keys[1], keys[2], "a definite 4xx drops the key")
    }

    func testSnoozeNeedsTheServerAndIsNeverQueued() async {
        let fake: FakeDozorSource = FakeDozorSource()
        let store: IncidentsStore = makeStore(fake)
        await store.refresh()
        await fake.setNextError(.offline)
        let result: IncidentsStore.ActionResult = await store.snooze(incidentID: FakeDozorSource.criticalIncidentID, minutes: 10)
        XCTAssertEqual(result, .failed("error.offline"))
        XCTAssertTrue(store.pending.isEmpty)
        let ok: IncidentsStore.ActionResult = await store.snooze(incidentID: FakeDozorSource.criticalIncidentID, minutes: 10)
        XCTAssertEqual(ok, .done)
        let snoozes: [(incidentID: String, minutes: Int)] = await fake.snoozes
        XCTAssertEqual(snoozes.count, 1)
    }

    func testDismissedAlertDoesNotComeBackOnRefresh() async {
        let store: IncidentsStore = makeStore(FakeDozorSource())
        await store.refresh()
        store.dismissAlert()
        XCTAssertNil(store.alertIncident)
        await store.refresh()
        XCTAssertNil(store.alertIncident)
    }

    func testNoteValidationAndOfflineQueue() async {
        let fake: FakeDozorSource = FakeDozorSource()
        let store: IncidentsStore = makeStore(fake)
        await store.refresh()
        let empty: IncidentsStore.ActionResult = await store.perform(.note, incidentID: FakeDozorSource.criticalIncidentID, note: "  ")
        XCTAssertEqual(empty, .failed("incident.note.empty"))
        await fake.setNextError(.timeout)
        let queued: IncidentsStore.ActionResult = await store.perform(.note, incidentID: FakeDozorSource.criticalIncidentID, note: " checking logs ")
        XCTAssertEqual(queued, .queued)
        XCTAssertEqual(store.pending.first?.noteText, "checking logs")
    }

    func testFailedRefreshKeepsTheLastList() async {
        let fake: FakeDozorSource = FakeDozorSource()
        let store: IncidentsStore = makeStore(fake)
        await store.refresh()
        await fake.setNextError(.offline)
        await store.refresh()
        XCTAssertEqual(store.incidents.count, 4)
        XCTAssertEqual(store.loadState, .loaded)
    }

    func testFirstRefreshFailureShowsAMessageKey() async {
        let fake: FakeDozorSource = FakeDozorSource()
        await fake.setNextError(.offline)
        let store: IncidentsStore = makeStore(fake)
        await store.refresh()
        XCTAssertEqual(store.loadState, .failed("error.offline"))
    }

    func testDetailViewModelQueuesNoteOfflineAndShowsIt() async {
        let fake: FakeDozorSource = FakeDozorSource()
        let store: IncidentsStore = makeStore(fake)
        await store.refresh()
        let vm: IncidentDetailViewModel = IncidentDetailViewModel(store: store, incidentID: FakeDozorSource.criticalIncidentID)
        await vm.load()
        XCTAssertEqual(vm.detail?.events.count, 3)
        vm.noteText = "on it"
        await fake.setNextError(.offline)
        await vm.sendNote()
        XCTAssertEqual(vm.message, "incident.queued.info")
        XCTAssertEqual(vm.noteText, "")
        XCTAssertEqual(vm.queuedNotes.count, 1)
    }

    // MARK: queue bound to the session

    private func signedInManager(_ fake: FakeDozorSource, stores: StoreRegistry, userEmail: String = "demo@dozor.test") async throws -> (SessionManager, SessionVault) {
        let vault: SessionVault = SessionVault(keychain: InMemoryKeychain())
        let manager: SessionManager = SessionManager(vault: vault, defaults: freshDefaults(), initialTarget: .cloud(.ru)) { (_: ServerTarget) -> DozorSource in fake }
        manager.queueStoreFactory = { (owner: String) -> QueueStoring in stores.store(for: owner) }
        guard case .session(let response) = try await fake.login(email: userEmail, password: FakeDozorSource.demoPassword) else { throw APIError.invalidResponse }
        try manager.complete(response)
        return (manager, vault)
    }

    func testSignOutEmptiesAndClosesTheQueue() async throws {
        let stores: StoreRegistry = StoreRegistry()
        let fake: FakeDozorSource = FakeDozorSource()
        let (manager, _) = try await signedInManager(fake, stores: stores)
        guard case .signedIn(let user) = manager.state else { return XCTFail("signed in") }
        let queue: OfflineActionQueue = manager.offlineQueue(for: user)
        _ = try await queue.enqueue(kind: .ack, incidentID: "a", now: frozen)
        let owner: String = QueueOwner.make(targetStorage: "cloud:ru", userID: user.id)
        XCTAssertEqual(stores.store(for: owner).load().count, 1)
        await manager.signOut()
        XCTAssertTrue(stores.store(for: owner).load().isEmpty)
        do {
            _ = try await queue.enqueue(kind: .ack, incidentID: "b", now: frozen)
            XCTFail("a closed queue accepts nothing")
        } catch {
            XCTAssertEqual(error as? OfflineQueueError, .closed)
        }
        XCTAssertTrue(stores.store(for: owner).load().isEmpty)
    }

    func testExpiredSessionEmptiesTheQueue() async throws {
        let stores: StoreRegistry = StoreRegistry()
        let fake: FakeDozorSource = FakeDozorSource()
        let (manager, vault) = try await signedInManager(fake, stores: stores)
        guard case .signedIn(let user) = manager.state else { return XCTFail("signed in") }
        let queue: OfflineActionQueue = manager.offlineQueue(for: user)
        _ = try await queue.enqueue(kind: .escalate, incidentID: "a", now: frozen)
        let owner: String = QueueOwner.make(targetStorage: "cloud:ru", userID: user.id)
        let token: String = try XCTUnwrap(vault.accessToken())
        manager.expireSession(rejectedTokenHash: token.hashValue)
        XCTAssertEqual(manager.state, .signedOut)
        XCTAssertTrue(stores.store(for: owner).load().isEmpty)
    }

    func testAnotherUserSigningInDoesNotGetTheQueueOfTheFirst() async throws {
        let stores: StoreRegistry = StoreRegistry()
        let fake: FakeDozorSource = FakeDozorSource()
        let first: SessionUser = SessionUser(id: "user-1", email: "a@b.co", name: nil, locale: "ru", timezone: "UTC")
        let second: SessionUser = SessionUser(id: "user-2", email: "c@d.co", name: nil, locale: "ru", timezone: "UTC")
        let manager: SessionManager = SessionManager(vault: SessionVault(keychain: InMemoryKeychain()), defaults: freshDefaults(), initialTarget: .cloud(.ru)) { (_: ServerTarget) -> DozorSource in fake }
        manager.queueStoreFactory = { (owner: String) -> QueueStoring in stores.store(for: owner) }
        let firstQueue: OfflineActionQueue = manager.offlineQueue(for: first)
        _ = try await firstQueue.enqueue(kind: .ack, incidentID: "a", now: frozen)
        let secondQueue: OfflineActionQueue = manager.offlineQueue(for: second)
        let seen: [QueuedAction] = await secondQueue.pending
        XCTAssertTrue(seen.isEmpty, "the second user starts with an empty queue")
        await manager.lastQueueClose?.value
        let stale: Int = await firstQueue.count
        XCTAssertEqual(stale, 0, "the first user's queue was closed when the owner changed")
    }
}

/// Hands out one in-memory store per owner (the factory of the session manager is called more than once).
final class StoreRegistry: @unchecked Sendable {
    private let lock: NSLock = NSLock()
    private var stores: [String: InMemoryQueueStore] = [:]

    func store(for owner: String) -> InMemoryQueueStore {
        lock.lock(); defer { lock.unlock() }
        if let existing: InMemoryQueueStore = stores[owner] { return existing }
        let created: InMemoryQueueStore = InMemoryQueueStore()
        stores[owner] = created
        return created
    }
}
