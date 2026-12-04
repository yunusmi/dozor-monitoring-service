import XCTest

// The App Group store of the widgets: bound to the session owner, wiped at sign-out, never older over newer.
final class WidgetStoreTests: XCTestCase {
    private var suiteName: String = ""
    private var defaults: UserDefaults!
    private var changes: Int = 0
    private var store: WidgetSnapshotStore!
    private let base: Date = Date(timeIntervalSince1970: 1_800_000_000)

    override func setUp() {
        super.setUp()
        suiteName = "dozor.widget.tests." + UUID().uuidString
        defaults = UserDefaults(suiteName: suiteName)!
        changes = 0
        store = WidgetSnapshotStore(defaults: defaults, onChange: { [unowned self] in self.changes += 1 })
    }

    override func tearDown() {
        defaults.removePersistentDomain(forName: suiteName)
        store = nil
        defaults = nil
        super.tearDown()
    }

    private func incidents(open: Int, at date: Date) -> WidgetIncidentsData {
        return WidgetIncidentsData(openCount: open, untakenCount: open, top: nil, updatedAt: date)
    }

    func testWriteWithoutSessionIsRefused() {
        XCTAssertFalse(store.publishIncidents(owner: "a", incidents(open: 1, at: base)))
        XCTAssertNil(store.read().incidents)
        XCTAssertFalse(store.read().isSignedIn)
        XCTAssertEqual(changes, 0)
    }

    func testWriteForTheOwnerIsReadBack() {
        store.startSession(owner: "a")
        XCTAssertTrue(store.publishIncidents(owner: "a", incidents(open: 2, at: base)))
        let snapshot: WidgetSnapshot = store.read()
        XCTAssertTrue(snapshot.isSignedIn)
        XCTAssertEqual(snapshot.incidents, incidents(open: 2, at: base))
        XCTAssertEqual(changes, 2)
    }

    func testWriteForAnotherOwnerIsRefused() {
        store.startSession(owner: "a")
        XCTAssertFalse(store.publishIncidents(owner: "b", incidents(open: 1, at: base)))
        XCTAssertNil(store.read().incidents)
    }

    func testOlderDataNeverReplacesNewer() {
        store.startSession(owner: "a")
        XCTAssertTrue(store.publishIncidents(owner: "a", incidents(open: 3, at: base)))
        XCTAssertFalse(store.publishIncidents(owner: "a", incidents(open: 1, at: base.addingTimeInterval(-1))))
        XCTAssertEqual(store.read().incidents?.openCount, 3)
        // Same time, different content (a queued action applied locally): accepted.
        XCTAssertTrue(store.publishIncidents(owner: "a", incidents(open: 2, at: base)))
        XCTAssertEqual(store.read().incidents?.openCount, 2)
    }

    func testIdenticalWriteDoesNotReloadWidgets() {
        store.startSession(owner: "a")
        XCTAssertTrue(store.publishIncidents(owner: "a", incidents(open: 1, at: base)))
        let before: Int = changes
        XCTAssertFalse(store.publishIncidents(owner: "a", incidents(open: 1, at: base)))
        XCTAssertEqual(changes, before)
    }

    func testNilRemovesThePart() {
        store.startSession(owner: "a")
        store.publishIncidents(owner: "a", incidents(open: 1, at: base))
        XCTAssertTrue(store.publishIncidents(owner: "a", nil))
        XCTAssertNil(store.read().incidents)
    }

    func testEndSessionWipesEverything() {
        store.startSession(owner: "a")
        store.publishIncidents(owner: "a", incidents(open: 1, at: base))
        store.publishOnCall(owner: "a", WidgetOnCallData(onCallNow: true, at: base, timeZone: "UTC", updatedAt: base))
        store.endSession()
        XCTAssertEqual(store.read(), WidgetSnapshot.empty)
        // A late write of the signed-out owner cannot bring anything back.
        XCTAssertFalse(store.publishIncidents(owner: "a", incidents(open: 1, at: base.addingTimeInterval(10))))
        XCTAssertEqual(store.read(), WidgetSnapshot.empty)
    }

    func testAnotherOwnerSessionWipesThePreviousData() {
        store.startSession(owner: "a")
        store.publishIncidents(owner: "a", incidents(open: 1, at: base))
        store.startSession(owner: "b")
        XCTAssertNil(store.read().incidents)
        XCTAssertTrue(store.read().isSignedIn)
    }

    func testSameOwnerSessionKeepsData() {
        store.startSession(owner: "a")
        store.publishIncidents(owner: "a", incidents(open: 1, at: base))
        let before: Int = changes
        store.startSession(owner: "a")
        XCTAssertEqual(store.read().incidents?.openCount, 1)
        XCTAssertEqual(changes, before)
    }

    func testOwnerIsStoredHashed() {
        store.startSession(owner: "cloud:ru|user-1")
        let stored: String? = defaults.string(forKey: WidgetSnapshotStore.Key.owner)
        XCTAssertNotNil(stored)
        XCTAssertFalse(stored?.contains("user-1") ?? true)
        XCTAssertEqual(stored, WidgetSnapshotStore.ownerTag("cloud:ru|user-1"))
        XCTAssertEqual(stored?.count, 64)
    }

    func testDamagedValueReadsAsMissing() {
        store.startSession(owner: "a")
        defaults.set(Data("not json".utf8), forKey: WidgetSnapshotStore.Key.incidents)
        XCTAssertNil(store.read().incidents)
        // And a damaged value does not block a new write.
        XCTAssertTrue(store.publishIncidents(owner: "a", incidents(open: 1, at: base)))
        XCTAssertEqual(store.read().incidents?.openCount, 1)
    }

    func testServicesRowsAreCapped() {
        store.startSession(owner: "a")
        var rows: [WidgetServiceRow] = []
        for index in 0..<40 {
            rows.append(WidgetServiceRow(name: "s" + String(index), health: .ok, detail: nil))
        }
        let data: WidgetServicesData = WidgetServicesData(projectName: nil, envName: "production", ok: 40, total: 40, rows: rows, updatedAt: base)
        XCTAssertTrue(store.publishServices(owner: "a", data))
        XCTAssertEqual(store.read().services?.rows.count, WidgetServicesData.maxRows)
    }

    func testOnCallRoundTrip() {
        store.startSession(owner: "a")
        let data: WidgetOnCallData = WidgetOnCallData(onCallNow: false, at: base.addingTimeInterval(86_400), timeZone: "Europe/Moscow", updatedAt: base)
        XCTAssertTrue(store.publishOnCall(owner: "a", data))
        XCTAssertEqual(store.read().onCall, data)
    }
    func testStartSessionTellsWhetherTheOwnerChanged() {
        XCTAssertTrue(store.startSession(owner: "a"))
        XCTAssertFalse(store.startSession(owner: "a"))
        XCTAssertTrue(store.startSession(owner: "b"))
        store.endSession()
        XCTAssertTrue(store.startSession(owner: "b"))
    }
}
