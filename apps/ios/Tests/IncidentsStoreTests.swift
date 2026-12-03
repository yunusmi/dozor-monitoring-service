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

    private func makeStore(_ fake: FakeDozorSource, queue: OfflineActionQueue? = nil, counter: KeyCounter = KeyCounter()) -> IncidentsStore {
        let actual: OfflineActionQueue = queue ?? OfflineActionQueue(store: InMemoryQueueStore())
        return IncidentsStore(
            source: fake,
            queue: actual,
            userID: FakeDozorSource.demoUserID,
            timeZone: TimeZone(identifier: "UTC")!,
            clock: DozorClock.fixed(frozen),
            makeKey: { counter.next() }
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

    func testRepeatedTapWhileQueuedDoesNotCreateASecondAction() async {
        let fake: FakeDozorSource = FakeDozorSource()
        let store: IncidentsStore = makeStore(fake)
        await store.refresh()
        await fake.setNextError(.offline)
        _ = await store.perform(.escalate, incidentID: FakeDozorSource.criticalIncidentID)
        await fake.setNextError(.offline)
        _ = await store.perform(.escalate, incidentID: FakeDozorSource.criticalIncidentID)
        XCTAssertEqual(store.pending.count, 1)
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

    func testSessionManagerClearsTheQueueFileWhenTheSessionEnds() async throws {
        let queueStore: InMemoryQueueStore = InMemoryQueueStore([QueuedAction(id: "k", kind: .ack, incidentID: "a", noteText: nil, createdAt: frozen)])
        let fake: FakeDozorSource = FakeDozorSource()
        let defaults: UserDefaults = UserDefaults(suiteName: "dev.dozor.tests." + UUID().uuidString)!
        let manager: SessionManager = SessionManager(vault: SessionVault(keychain: InMemoryKeychain()), defaults: defaults, initialTarget: .cloud(.ru)) { (_: ServerTarget) -> DozorSource in fake }
        manager.queueStore = queueStore
        await manager.signOut()
        XCTAssertTrue(queueStore.load().isEmpty)
    }
}
