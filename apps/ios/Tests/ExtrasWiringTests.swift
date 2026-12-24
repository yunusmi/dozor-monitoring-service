import WatchConnectivity
import XCTest
@testable import Dozor

/// Remembers what the screens hand to the widgets.
@MainActor
final class RecordingWidgets: WidgetPublishing {
    private(set) var services: [WidgetServicesData?] = []
    private(set) var onCall: [WidgetOnCallData?] = []

    func publishServices(_ data: WidgetServicesData?) {
        services.append(data)
    }

    func publishOnCall(_ data: WidgetOnCallData?) {
        onCall.append(data)
    }
}

final class ReloadCounter: @unchecked Sendable {
    private let lock: NSLock = NSLock()
    private var value: Int = 0

    func bump() {
        lock.lock(); defer { lock.unlock() }
        value += 1
    }

    var count: Int {
        lock.lock(); defer { lock.unlock() }
        return value
    }
}

final class OutcomeBox: @unchecked Sendable {
    var outcome: WatchOutcome?
}

final class PublishGateTests: XCTestCase {
    private let start: Date = Date(timeIntervalSince1970: 1_796_000_000)

    func testSameContentIsSkippedUntilTheRenewalPasses() {
        var gate: PublishGate<Int> = PublishGate<Int>(refreshEvery: 300)
        XCTAssertTrue(gate.shouldPublish(1, now: start))
        XCTAssertFalse(gate.shouldPublish(1, now: start.addingTimeInterval(60)))
        XCTAssertFalse(gate.shouldPublish(1, now: start.addingTimeInterval(299)))
        XCTAssertTrue(gate.shouldPublish(1, now: start.addingTimeInterval(301)))
        // The renewal restarts the interval.
        XCTAssertFalse(gate.shouldPublish(1, now: start.addingTimeInterval(400)))
    }

    func testChangedContentIsPublishedAtOnceAndNilCountsAsContent() {
        var gate: PublishGate<Int> = PublishGate<Int>(refreshEvery: 300)
        XCTAssertTrue(gate.shouldPublish(nil, now: start))
        XCTAssertFalse(gate.shouldPublish(nil, now: start.addingTimeInterval(1)))
        XCTAssertTrue(gate.shouldPublish(2, now: start.addingTimeInterval(2)))
        XCTAssertTrue(gate.shouldPublish(3, now: start.addingTimeInterval(3)))
        gate.reset()
        XCTAssertTrue(gate.shouldPublish(3, now: start.addingTimeInterval(4)))
    }
}

final class ExtrasLogicTests: XCTestCase {
    private let t0: Date = Date(timeIntervalSince1970: 1_796_000_000)

    private func slot(_ user: String, _ from: Double, _ to: Double) -> OnCallSlot {
        return OnCallSlot(userID: user, startsAt: t0.addingTimeInterval(from), endsAt: t0.addingTimeInterval(to), source: .layer)
    }

    func testBackToBackShiftsAreOneShiftAndAGapIsNot() {
        let merged: [WidgetShiftInput] = ExtrasLogic.mergedShifts([slot("me", 3600, 7200), slot("me", 0, 3600), slot("me", 9000, 9600)])
        XCTAssertEqual(merged.count, 2)
        XCTAssertEqual(merged[0], WidgetShiftInput(startsAt: t0, endsAt: t0.addingTimeInterval(7200)))
        XCTAssertEqual(merged[1].startsAt, t0.addingTimeInterval(9000))
    }

    func testTheTileSaysOnCallUntilTheEndOfTheWholeRun() {
        let shifts: [WidgetShiftInput] = ExtrasLogic.mergedShifts([slot("me", 0, 3600), slot("me", 3600, 7200)])
        let schedule: WidgetScheduleInput = WidgetScheduleInput(timeZone: "UTC", listsMe: true, myShifts: shifts)
        let decision: WidgetOnCallDecision = WidgetLogic.onCallDecision(schedules: [schedule], now: t0.addingTimeInterval(1800))
        guard case .publish(let data?) = decision else { return XCTFail("a shift is published") }
        XCTAssertTrue(data.onCallNow)
        XCTAssertEqual(data.at, t0.addingTimeInterval(7200))
    }

    func testServicesDataCountsHealthyOnesAndLeavesUnknownOutOfTheRows() {
        let services: [Service] = ["a", "b", "c", "d"].map { (name: String) -> Service in
            Service(id: name, name: name, type: "api", ownerTeam: nil, envs: [])
        }
        let states: [String: ServiceState] = ["a": .ok, "b": .critical, "c": .noData, "d": .warning]
        let data: WidgetServicesData = ExtrasLogic.servicesData(envName: "production", services: services, states: states, updatedAt: t0)
        XCTAssertEqual(data.ok, 1)
        XCTAssertEqual(data.total, 4)
        XCTAssertEqual(data.rows.map { $0.name }, ["b", "d", "a"])
        XCTAssertEqual(ExtrasLogic.content(data)?.updatedAt, Date(timeIntervalSince1970: 0))
    }
}

@MainActor
final class ExtrasPublishingTests: XCTestCase {
    private let frozen: Date = Date(timeIntervalSince1970: 1_796_000_000)

    func testServicesAreHandedOverOnceWhileNothingChanges() async {
        let recorder: RecordingWidgets = RecordingWidgets()
        let store: ServicesStore = ServicesStore(source: FakeDozorSource(), timeZone: TimeZone(identifier: "UTC")!, clock: DozorClock.fixed(frozen), extras: recorder)
        await store.refresh()
        await store.refresh()
        XCTAssertEqual(recorder.services.count, 1)
        XCTAssertEqual(recorder.services.first??.total, store.services.count)
    }

    func testOnCallIsHandedOverOnceAcrossSchedules() async {
        let recorder: RecordingWidgets = RecordingWidgets()
        let store: OnCallStore = OnCallStore(source: FakeDozorSource(), userID: FakeDozorSource.demoUserID, clock: DozorClock.fixed(frozen), extras: recorder)
        await store.refresh()
        await store.refresh()
        XCTAssertEqual(recorder.onCall.count, 1)
        XCTAssertNotNil(recorder.onCall.first ?? nil)
    }

    func testNoWidgetsMeansNothingIsPublished() async {
        let store: ServicesStore = ServicesStore(source: FakeDozorSource(), clock: DozorClock.fixed(frozen))
        await store.refresh()
        XCTAssertEqual(store.loadState, .loaded)
    }
}

@MainActor
final class ExtrasBridgeTests: XCTestCase {
    private let frozen: Date = Date(timeIntervalSince1970: 1_796_000_000)

    private func freshDefaults() -> UserDefaults {
        return UserDefaults(suiteName: "dev.dozor.tests." + UUID().uuidString)!
    }

    private func makeStore(owner: String) -> IncidentsStore {
        return IncidentsStore(
            source: FakeDozorSource(),
            queue: OfflineActionQueue(store: InMemoryQueueStore()),
            userID: FakeDozorSource.demoUserID,
            timeZone: TimeZone(identifier: "UTC")!,
            clock: DozorClock.fixed(frozen),
            owner: owner,
            defaults: freshDefaults()
        )
    }

    private func sampleServices() -> WidgetServicesData {
        return WidgetServicesData(projectName: nil, envName: "production", ok: 1, total: 2, rows: [WidgetServiceRow(name: "api", health: .ok, detail: nil)], updatedAt: frozen)
    }

    private func reply(_ watch: PhoneWatchBridge) -> WatchOutcome? {
        let message: [String: Any] = WatchCodec.message(WatchCommand(kind: .ack, incidentID: "x"), key: WatchCodec.commandKey)
        var outcome: WatchOutcome? = nil
        watch.session(WCSession.default, didReceiveMessage: message) { (answer: [String: Any]) in
            outcome = WatchCodec.decode(WatchReply.self, from: answer, key: WatchCodec.replyKey)?.outcome
        }
        return outcome
    }

    func testSignOutWipesTheWidgetDataAndRefusesLaterWrites() {
        let widgets: WidgetSnapshotStore = WidgetSnapshotStore(defaults: freshDefaults())
        let watch: PhoneWatchBridge = PhoneWatchBridge()
        let bridge: AppExtrasBridge = AppExtrasBridge(widgets: widgets, watch: watch)
        let store: IncidentsStore = makeStore(owner: "a")
        bridge.attach(store: store, owner: "a")
        bridge.publishServices(sampleServices())
        XCTAssertNotNil(widgets.read().services)
        XCTAssertTrue(widgets.read().isSignedIn)

        bridge.signedOut()
        XCTAssertEqual(widgets.read(), WidgetSnapshot.empty)
        bridge.publishServices(sampleServices())
        XCTAssertNil(widgets.read().services)
    }

    func testSwitchingAccountWipesThePreviousAccountsData() {
        let widgets: WidgetSnapshotStore = WidgetSnapshotStore(defaults: freshDefaults())
        let bridge: AppExtrasBridge = AppExtrasBridge(widgets: widgets, watch: PhoneWatchBridge())
        let first: IncidentsStore = makeStore(owner: "a")
        let second: IncidentsStore = makeStore(owner: "b")
        bridge.attach(store: first, owner: "a")
        bridge.publishServices(sampleServices())
        bridge.publishOnCall(WidgetOnCallData(onCallNow: false, at: nil, timeZone: "UTC", updatedAt: frozen))
        XCTAssertNotNil(widgets.read().services)

        bridge.attach(store: second, owner: "b")
        let snapshot: WidgetSnapshot = widgets.read()
        XCTAssertNil(snapshot.services)
        XCTAssertNil(snapshot.onCall)
        XCTAssertEqual(snapshot.owner, WidgetSnapshotStore.ownerTag("b"))
    }

    func testWatchAnswersSignedOutAfterSignOutAndUnavailableWhenNobodyIsAttachedYet() {
        let watch: PhoneWatchBridge = PhoneWatchBridge()
        // A background launch before the session exists: not signed out, just not ready.
        XCTAssertEqual(reply(watch), .unavailable)
        watch.setHandler(nil, signedIn: false)
        XCTAssertEqual(reply(watch), .signedOut)
        watch.setHandler(nil, signedIn: true)
        XCTAssertEqual(reply(watch), .unavailable)
    }

    func testSignOutOfTheBridgeMakesTheWatchSayThePhoneIsSignedOut() {
        let watch: PhoneWatchBridge = PhoneWatchBridge()
        let bridge: AppExtrasBridge = AppExtrasBridge(widgets: WidgetSnapshotStore(defaults: freshDefaults()), watch: watch)
        let store: IncidentsStore = makeStore(owner: "a")
        bridge.attach(store: store, owner: "a")
        bridge.signedOut()
        XCTAssertEqual(reply(watch), .signedOut)
    }

    func testUnreadableCommandIsAFailure() {
        let watch: PhoneWatchBridge = PhoneWatchBridge()
        var outcome: WatchOutcome? = nil
        watch.session(WCSession.default, didReceiveMessage: ["junk": 1]) { (answer: [String: Any]) in
            outcome = WatchCodec.decode(WatchReply.self, from: answer, key: WatchCodec.replyKey)?.outcome
        }
        XCTAssertEqual(outcome, .failed)
    }

    func testIncidentsAreNotRewrittenWhenNothingVisibleChangedAndUseTheServerCount() async {
        let manual: ManualClock = ManualClock(frozen)
        let reloads: ReloadCounter = ReloadCounter()
        let widgets: WidgetSnapshotStore = WidgetSnapshotStore(defaults: freshDefaults(), onChange: { reloads.bump() })
        let bridge: AppExtrasBridge = AppExtrasBridge(widgets: widgets, watch: PhoneWatchBridge())
        let store: IncidentsStore = IncidentsStore(
            source: FakeDozorSource(),
            queue: OfflineActionQueue(store: InMemoryQueueStore()),
            userID: FakeDozorSource.demoUserID,
            timeZone: TimeZone(identifier: "UTC")!,
            clock: manual.clock,
            owner: "a",
            defaults: freshDefaults()
        )
        store.countsOpenOnServer = true
        bridge.attach(store: store, owner: "a")
        await store.refresh()
        bridge.publishIncidents()
        XCTAssertEqual(widgets.read().incidents?.openCount, store.openTotal)
        XCTAssertEqual(store.openTotal, 2)
        let after: Int = reloads.count
        manual.advance(by: 60)
        await store.refresh()
        bridge.publishIncidents()
        XCTAssertEqual(reloads.count, after)
        // Past the renewal the tile is refreshed so it does not read as old.
        manual.advance(by: 400)
        await store.refresh()
        bridge.publishIncidents()
        XCTAssertEqual(reloads.count, after + 1)
    }

    func testAckAnsweredQueuedWhenMineOnlyThroughAQueuedAck() {
        var mine: WatchIncident = WatchIncident(id: "i", number: 1, title: "t", critical: true, state: .acknowledged, ownedByMe: true, escalated: false, queued: true, startedAt: frozen, escalateAt: nil)
        XCTAssertEqual(WatchLogic.ackRefusal(incidentID: "i", current: [mine], queuedAcks: ["i"]), .queued)
        mine.queued = false
        XCTAssertEqual(WatchLogic.ackRefusal(incidentID: "i", current: [mine]), .failed)
    }

    private func tokens(_ access: String) -> MobileTokens {
        return MobileTokens(accessToken: access, refreshToken: "r", expiresIn: 60)
    }

    private func user(_ id: String) -> SessionUser {
        return SessionUser(id: id, email: id + "@dozor.test", name: nil, locale: "ru", timezone: "UTC")
    }

    private func makeManager(vault: SessionVault, defaults: UserDefaults? = nil, protectedData: Bool = true) -> SessionManager {
        let fake: FakeDozorSource = FakeDozorSource()
        return SessionManager(vault: vault, defaults: defaults ?? freshDefaults(), initialTarget: .cloud(.ru), protectedDataAvailable: protectedData) { (_: ServerTarget) -> DozorSource in fake }
    }

    func testWatchAckOfAnIncidentTakenByAQueuedAckIsAnsweredQueued() async {
        let fake: FakeDozorSource = FakeDozorSource()
        let store: IncidentsStore = IncidentsStore(
            source: fake,
            queue: OfflineActionQueue(store: InMemoryQueueStore()),
            userID: FakeDozorSource.demoUserID,
            timeZone: TimeZone(identifier: "UTC")!,
            clock: DozorClock.fixed(frozen),
            owner: "a",
            defaults: freshDefaults()
        )
        await store.refresh()
        await fake.setNextError(.offline)
        let first: IncidentsStore.ActionResult = await store.perform(.ack, incidentID: FakeDozorSource.criticalIncidentID)
        XCTAssertEqual(first, .queued)
        let watch: PhoneWatchBridge = PhoneWatchBridge()
        let bridge: AppExtrasBridge = AppExtrasBridge(widgets: WidgetSnapshotStore(defaults: freshDefaults()), watch: watch)
        bridge.attach(store: store, owner: "a")
        let message: [String: Any] = WatchCodec.message(WatchCommand(kind: .ack, incidentID: FakeDozorSource.criticalIncidentID), key: WatchCodec.commandKey)
        let answered: XCTestExpectation = expectation(description: "reply")
        let box: OutcomeBox = OutcomeBox()
        watch.session(WCSession.default, didReceiveMessage: message) { (answer: [String: Any]) in
            box.outcome = WatchCodec.decode(WatchReply.self, from: answer, key: WatchCodec.replyKey)?.outcome
            answered.fulfill()
        }
        await fulfillment(of: [answered], timeout: 5)
        XCTAssertEqual(box.outcome, .queued)
        XCTAssertEqual(store.pending.count, 1, "no second action was queued")
    }

    func testAnUnknownSessionIsNotASignOut() throws {
        let keychain: InMemoryKeychain = InMemoryKeychain()
        let vault: SessionVault = SessionVault(keychain: keychain)
        try vault.save(StoredSession(user: user("u"), tokens: tokens("keep"), savedAt: frozen, serverTarget: "cloud:ru"))
        let defaults: UserDefaults = freshDefaults()
        defaults.set(true, forKey: SessionManager.installMarkerKey)
        keychain.failure = .unexpectedStatus(-25308)
        let manager: SessionManager = makeManager(vault: vault, defaults: defaults)
        XCTAssertEqual(manager.state, .signedOut)

        let widgets: WidgetSnapshotStore = WidgetSnapshotStore(defaults: freshDefaults())
        let owner: String = QueueOwner.make(targetStorage: "cloud:ru", userID: "u")
        widgets.startSession(owner: owner)
        widgets.publishOnCall(owner: owner, WidgetOnCallData(onCallNow: false, at: nil, timeZone: "UTC", updatedAt: frozen))
        let watch: PhoneWatchBridge = PhoneWatchBridge()
        manager.enableExtras(AppExtrasBridge(widgets: widgets, watch: watch))
        XCTAssertNotNil(widgets.read().onCall, "nothing is wiped while the session is unknown")
        XCTAssertEqual(reply(watch), .unavailable)

        keychain.failure = nil
        manager.protectedDataBecameAvailable()
        XCTAssertEqual(manager.state, .signedIn(user("u")))
        XCTAssertNotNil(widgets.read().onCall, "the same account keeps its data")
    }

    func testSwitchingAccountThroughTheSessionWipesTheWidgetData() throws {
        let vault: SessionVault = SessionVault(keychain: InMemoryKeychain())
        let manager: SessionManager = makeManager(vault: vault)
        let widgets: WidgetSnapshotStore = WidgetSnapshotStore(defaults: freshDefaults())
        let bridge: AppExtrasBridge = AppExtrasBridge(widgets: widgets, watch: PhoneWatchBridge())
        manager.enableExtras(bridge)
        try manager.complete(SessionResponse(user: user("one"), tokens: tokens("t1")))
        bridge.publishServices(sampleServices())
        XCTAssertNotNil(widgets.read().services)
        try manager.complete(SessionResponse(user: user("two"), tokens: tokens("t2")))
        XCTAssertNil(widgets.read().services)
        XCTAssertEqual(widgets.read().owner, WidgetSnapshotStore.ownerTag(QueueOwner.make(targetStorage: "cloud:ru", userID: "two")))
    }

    func testExpiredSessionWipesTheWidgetsAndTheWatchHearsSignedOut() throws {
        let vault: SessionVault = SessionVault(keychain: InMemoryKeychain())
        let manager: SessionManager = makeManager(vault: vault)
        let widgets: WidgetSnapshotStore = WidgetSnapshotStore(defaults: freshDefaults())
        let watch: PhoneWatchBridge = PhoneWatchBridge()
        let bridge: AppExtrasBridge = AppExtrasBridge(widgets: widgets, watch: watch)
        manager.enableExtras(bridge)
        try manager.complete(SessionResponse(user: user("one"), tokens: tokens("t1")))
        bridge.publishServices(sampleServices())
        manager.expireSession(rejectedTokenHash: "t1".hashValue)
        XCTAssertEqual(manager.state, .signedOut)
        XCTAssertEqual(widgets.read(), WidgetSnapshot.empty)
        XCTAssertEqual(reply(watch), .signedOut)
    }

    func testTheSessionAttachesItsOwnStoreAndSignOutWipesTheWidgets() async throws {
        let fake: FakeDozorSource = FakeDozorSource()
        let vault: SessionVault = SessionVault(keychain: InMemoryKeychain())
        let manager: SessionManager = SessionManager(vault: vault, defaults: freshDefaults(), initialTarget: .cloud(.ru)) { (_: ServerTarget) -> DozorSource in fake }
        let widgets: WidgetSnapshotStore = WidgetSnapshotStore(defaults: freshDefaults())
        let watch: PhoneWatchBridge = PhoneWatchBridge()
        manager.enableExtras(AppExtrasBridge(widgets: widgets, watch: watch))
        XCTAssertFalse(widgets.read().isSignedIn)

        guard case .session(let response) = try await fake.login(email: "demo@dozor.test", password: FakeDozorSource.demoPassword) else { return XCTFail("session") }
        try manager.complete(response)
        XCTAssertTrue(widgets.read().isSignedIn)
        // One store per account: the screens get the very store the bridge publishes from.
        XCTAssertTrue(manager.incidentsStore(for: response.user) === manager.incidentsStore(for: response.user))

        await manager.signOut()
        XCTAssertEqual(widgets.read(), WidgetSnapshot.empty)
        XCTAssertEqual(reply(watch), .signedOut)
    }
}
