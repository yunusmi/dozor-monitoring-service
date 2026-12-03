import XCTest
@testable import Dozor

/// Collects the users reported by `onUserChanged` (the closure of the store is not allowed to capture a mutable variable).
final class UserSink: @unchecked Sendable {
    private let lock: NSLock = NSLock()
    private var values: [SessionUser] = []

    func add(_ user: SessionUser) {
        lock.lock(); defer { lock.unlock() }
        values.append(user)
    }

    var all: [SessionUser] {
        lock.lock(); defer { lock.unlock() }
        return values
    }
}

final class StringSink: @unchecked Sendable {
    private let lock: NSLock = NSLock()
    private var values: [String] = []

    func add(_ value: String) {
        lock.lock(); defer { lock.unlock() }
        values.append(value)
    }

    var all: [String] {
        lock.lock(); defer { lock.unlock() }
        return values
    }
}

@MainActor
final class ServicesStoreTests: XCTestCase {
    private let frozen: Date = Date(timeIntervalSince1970: 1_796_000_000)

    func testRefreshLoadsProductionServicesAndStates() async {
        let store: ServicesStore = ServicesStore(source: FakeDozorSource(), timeZone: TimeZone(identifier: "UTC")!, clock: DozorClock.fixed(frozen))
        await store.refresh()
        XCTAssertEqual(store.loadState, .loaded)
        XCTAssertEqual(store.environments.count, 3)
        XCTAssertEqual(store.selectedEnvironment?.key, "production")
        XCTAssertEqual(store.services.count, 8)
        XCTAssertEqual(store.summary.total, 8)
        XCTAssertEqual(store.summary.healthy, 7)
        XCTAssertEqual(store.rows.first?.state, .critical)
    }

    func testSwitchingTheEnvironmentReloadsTheList() async {
        let store: ServicesStore = ServicesStore(source: FakeDozorSource(), clock: DozorClock.fixed(frozen))
        await store.refresh()
        let staging: String = store.environments.first(where: { (env: DozorEnvironment) -> Bool in env.key == "staging" })?.id ?? ""
        await store.select(environment: staging)
        XCTAssertEqual(store.selectedEnvID, staging)
        XCTAssertTrue(store.services.isEmpty)
        XCTAssertEqual(store.loadState, .loaded)
    }

    func testFailureWithoutDataShowsTheMessageAndFailureWithDataKeepsTheList() async {
        let fake: FakeDozorSource = FakeDozorSource()
        let store: ServicesStore = ServicesStore(source: fake, clock: DozorClock.fixed(frozen))
        await fake.setNextError(.offline)
        await store.refresh()
        XCTAssertEqual(store.loadState, .failed("error.offline"))
        await store.refresh()
        XCTAssertEqual(store.loadState, .loaded)
        await fake.setNextError(.timeout)
        await store.refresh()
        XCTAssertEqual(store.loadState, .loaded)
        XCTAssertTrue(store.isStale)
        XCTAssertEqual(store.services.count, 8)
    }

    func testStatesAreOptionalWhenTheGraphFails() async {
        let fake: FakeDozorSource = FakeDozorSource()
        let store: ServicesStore = ServicesStore(source: fake, clock: DozorClock.fixed(frozen))
        // environments, services, graph: the third call fails.
        await fake.setNextErrorAfter(calls: 2, .timeout)
        await store.refresh()
        XCTAssertEqual(store.loadState, .loaded)
        XCTAssertEqual(store.services.count, 8)
        XCTAssertNil(store.rows.first?.state)
        XCTAssertEqual(store.summary.healthy, 0)
    }

    func testSilenceUsesOneKeyUntilItSucceeds() async {
        let fake: FakeDozorSource = FakeDozorSource()
        let counter: KeyCounter = KeyCounter()
        let service: Service = Service(id: FakeDozorSource.demoServiceID(0), name: "gateway", type: "http", ownerTeam: nil, envs: [])
        let detail: ServiceDetailStore = ServiceDetailStore(service: service, state: .critical, envID: nil, source: fake, keys: ActionKeys(make: { counter.next() }))
        await fake.setNextError(.offline)
        await detail.silence()
        XCTAssertEqual(detail.silenceState, .failed("error.offline"))
        await detail.silence()
        XCTAssertEqual(detail.silenceState, .done)
        let keys: [String] = await fake.keys
        XCTAssertEqual(keys, ["key-1", "key-1"])
        let silences: Int = await fake.silences.count
        XCTAssertEqual(silences, 1)
        // A new tap after success is a new action.
        await detail.silence()
        let after: [String] = await fake.keys
        XCTAssertEqual(after.last, "key-2")
    }

    func testSilenceDropsTheKeyAfterADefiniteRefusal() async {
        let fake: FakeDozorSource = FakeDozorSource()
        let counter: KeyCounter = KeyCounter()
        let service: Service = Service(id: "s", name: "x", type: "http", ownerTeam: nil, envs: [])
        let detail: ServiceDetailStore = ServiceDetailStore(service: service, state: nil, envID: nil, source: fake, keys: ActionKeys(make: { counter.next() }))
        await fake.setNextError(.server(status: 403, code: "forbidden", message: "", field: nil))
        await detail.silence()
        XCTAssertEqual(detail.silenceState, .failed("error.forbidden"))
        await detail.silence()
        let keys: [String] = await fake.keys
        XCTAssertEqual(keys, ["key-1", "key-2"])
    }

    func testChecksOfTheGatewayAreFour() async {
        let fake: FakeDozorSource = FakeDozorSource()
        let service: Service = Service(id: FakeDozorSource.demoServiceID(0), name: "gateway", type: "http", ownerTeam: nil, envs: [])
        let detail: ServiceDetailStore = ServiceDetailStore(service: service, state: .critical, envID: nil, source: fake)
        await detail.load()
        XCTAssertEqual(detail.checks.count, 4)
        XCTAssertEqual(detail.loadState, .loaded)
    }
}

@MainActor
final class OnCallStoreTests: XCTestCase {
    // Mon 2026-11-30 00:53:20Z; the demo rotation hands over on Fridays 10:00 Europe/Moscow.
    private let frozen: Date = Date(timeIntervalSince1970: 1_796_000_000)

    private func makeStore(_ fake: FakeDozorSource, viewer: String = "Asia/Yekaterinburg") -> OnCallStore {
        return OnCallStore(source: fake, userID: FakeDozorSource.demoUserID, viewerZone: TimeZone(identifier: viewer)!, clock: DozorClock.fixed(frozen))
    }

    private func makeFake() -> FakeDozorSource {
        let moment: Date = frozen
        return FakeDozorSource(now: { moment })
    }

    func testRefreshLoadsTheScheduleTimelineAndNames() async {
        let store: OnCallStore = makeStore(makeFake())
        await store.refresh()
        XCTAssertEqual(store.loadState, .loaded)
        XCTAssertEqual(store.schedule?.name, "Backend")
        XCTAssertEqual(store.scheduleZone.identifier, "Europe/Moscow")
        XCTAssertEqual(store.onCallNow?.primary.map { (slot: OnCallSlot) -> String in store.name(for: slot.userID) }, "Марк Лебедев")
        XCTAssertNotNil(store.onCallNow?.backup)
    }

    func testMyNextShiftStartsAtTheHandoverInTheScheduleZone() async {
        let store: OnCallStore = makeStore(makeFake())
        await store.refresh()
        let shift: OnCallSlot? = store.myShift
        // Friday 2026-12-04 10:00 Moscow = 07:00Z, a week long.
        XCTAssertEqual(shift?.startsAt, DozorDate.parse("2026-12-04T07:00:00Z"))
        XCTAssertEqual(shift?.endsAt, DozorDate.parse("2026-12-11T07:00:00Z"))
        XCTAssertEqual(store.name(for: FakeDozorSource.demoUserID), L10n.string("oncall.you"))
    }

    func testWeekHasSevenDaysAndTwoPeopleOnTheHandoverDay() async {
        let store: OnCallStore = makeStore(makeFake())
        await store.refresh()
        let week: [DayRotation] = store.week
        XCTAssertEqual(week.count, 7)
        // Mon..Thu one person; Fri 2026-12-04 hands over at 10:00.
        XCTAssertEqual(week[0].slots.count, 1)
        XCTAssertEqual(week[4].slots.count, 2)
        XCTAssertEqual(week[4].slots[1].startsAt, DozorDate.parse("2026-12-04T07:00:00Z"))
    }

    func testSwapCandidatesExcludeTheViewer() async {
        let store: OnCallStore = makeStore(makeFake())
        await store.refresh()
        let ids: [String] = store.swapCandidates.map { (member: OrgMember) -> String in member.userID }
        XCTAssertFalse(ids.contains(FakeDozorSource.demoUserID))
        XCTAssertEqual(Set(ids).count, ids.count)
        XCTAssertEqual(ids.count, 3)
    }

    func testMissingMemberListFallsBackToShortIds() async {
        let store: OnCallStore = makeStore(makeFake())
        XCTAssertEqual(store.name(for: "abcdef123"), L10n.format("oncall.member", "abcd"))
    }

    func testFailureWithoutDataThenStaleWithData() async {
        let fake: FakeDozorSource = makeFake()
        let store: OnCallStore = makeStore(fake)
        await fake.setNextError(.offline)
        await store.refresh()
        XCTAssertEqual(store.loadState, .failed("error.offline"))
        await store.refresh()
        XCTAssertEqual(store.loadState, .loaded)
        await fake.setNextError(.timeout)
        await store.refresh()
        XCTAssertTrue(store.isStale)
        XCTAssertNotNil(store.timeline)
    }

    // MARK: swap

    private func makeSwap(_ fake: FakeDozorSource, counter: KeyCounter) -> SwapViewModel {
        let start: Date = frozen.addingTimeInterval(4 * 86_400)
        let model: SwapViewModel = SwapViewModel(scheduleID: FakeDozorSource.demoScheduleID, scheduleZone: TimeZone(identifier: "Europe/Moscow")!, start: start, end: start.addingTimeInterval(86_400), source: fake, clock: DozorClock.fixed(frozen), keys: ActionKeys(make: { counter.next() }))
        return model
    }

    func testSwapNeedsAPersonFirst() async {
        let fake: FakeDozorSource = makeFake()
        let model: SwapViewModel = makeSwap(fake, counter: KeyCounter())
        await model.send()
        XCTAssertEqual(model.sendState, .idle)
        XCTAssertTrue(model.showsValidation)
        XCTAssertEqual(model.validation, .nobodyChosen)
        let calls: [String] = await fake.calls
        XCTAssertFalse(calls.contains("createSwapRequest"))
    }

    func testSwapRetryKeepsTheKeyAndAChangedSlotGetsANewOne() async {
        let fake: FakeDozorSource = makeFake()
        let counter: KeyCounter = KeyCounter()
        let model: SwapViewModel = makeSwap(fake, counter: counter)
        model.chosenID = FakeDozorSource.demoOrgMembers[1].userID
        await fake.setNextError(.offline)
        await model.send()
        XCTAssertEqual(model.sendState, .failed("error.offline"))
        await model.send()
        XCTAssertEqual(model.sendState, .sent)
        let keys: [String] = await fake.keys
        XCTAssertEqual(keys, ["key-1", "key-1"])
        let sent: Int = await fake.swapRequests.count
        XCTAssertEqual(sent, 1)
    }

    func testChangingTheSlotAfterAFailureIsAnotherAction() async {
        let fake: FakeDozorSource = makeFake()
        let model: SwapViewModel = makeSwap(fake, counter: KeyCounter())
        model.chosenID = FakeDozorSource.demoOrgMembers[1].userID
        await fake.setNextError(.timeout)
        await model.send()
        model.end = model.end.addingTimeInterval(3600)
        await model.send()
        let keys: [String] = await fake.keys
        XCTAssertEqual(keys, ["key-1", "key-2"])
    }

    func testSwapRefusalShowsTheMessageAndAllowsATryAgain() async {
        let fake: FakeDozorSource = makeFake()
        let model: SwapViewModel = makeSwap(fake, counter: KeyCounter())
        model.chosenID = FakeDozorSource.demoOrgMembers[1].userID
        await fake.setNextError(.server(status: 409, code: "conflict", message: "", field: nil))
        await model.send()
        XCTAssertEqual(model.sendState, .failed("error.conflict"))
        await model.send()
        XCTAssertEqual(model.sendState, .sent)
        let keys: [String] = await fake.keys
        XCTAssertEqual(keys, ["key-1", "key-2"])
    }
}

@MainActor
final class ProfileStoreTests: XCTestCase {
    private let user: SessionUser = SessionUser(id: FakeDozorSource.demoUserID, email: "demo@dozor.dev", name: nil, locale: "ru", timezone: "Europe/Moscow")

    func testLoadFillsTheDraftsAndTheRules() async {
        let store: ProfileStore = ProfileStore(source: FakeDozorSource(), user: user, applyLanguage: { (_: String) in })
        await store.load()
        XCTAssertEqual(store.loadState, .loaded)
        XCTAssertEqual(store.timezoneDraft, "Europe/Moscow")
        XCTAssertTrue(store.rulesLoaded)
        XCTAssertTrue(store.criticalOn)
        XCTAssertTrue(store.onlyOnShiftOn)
        XCTAssertFalse(store.quietHoursOn)
    }

    func testOnlyChangedFieldsAreSent() {
        let store: ProfileStore = ProfileStore(source: FakeDozorSource(), user: user, applyLanguage: { (_: String) in })
        XCTAssertNil(store.pendingChange())
        store.timezoneDraft = "Asia/Tokyo"
        store.nameDraft = "  Анна  "
        XCTAssertEqual(store.pendingChange(), UpdateMeRequest(name: "Анна", timezone: "Asia/Tokyo", locale: nil))
        store.timezoneDraft = "Not/AZone"
        XCTAssertNil(store.pendingChange()?.timezone)
    }

    func testSaveUpdatesTheSessionUserAndRemembersTheLanguage() async {
        let users: UserSink = UserSink()
        let languages: StringSink = StringSink()
        let store: ProfileStore = ProfileStore(source: FakeDozorSource(), user: user, onUserChanged: { (changed: SessionUser) in users.add(changed) }, applyLanguage: { (code: String) in languages.add(code) })
        await store.load()
        store.nameDraft = "Анна"
        store.timezoneDraft = "Asia/Tokyo"
        store.localeDraft = .en
        await store.saveProfile()
        XCTAssertEqual(store.profileSave, .saved)
        XCTAssertEqual(users.all.last?.timezone, "Asia/Tokyo")
        XCTAssertEqual(users.all.last?.name, "Анна")
        XCTAssertEqual(languages.all, ["en"])
        XCTAssertNil(store.pendingChange())
    }

    func testRefusedSaveKeepsTheDraft() async {
        let fake: FakeDozorSource = FakeDozorSource()
        let store: ProfileStore = ProfileStore(source: fake, user: user, applyLanguage: { (_: String) in })
        store.timezoneDraft = "Asia/Tokyo"
        await fake.setNextError(.offline)
        await store.saveProfile()
        XCTAssertEqual(store.profileSave, .failed("error.offline"))
        XCTAssertEqual(store.timezoneDraft, "Asia/Tokyo")
        XCTAssertNotNil(store.pendingChange())
        let calls: [String] = await fake.calls
        XCTAssertEqual(calls, ["updateMe"])
        let keys: [String] = await fake.keys
        XCTAssertTrue(keys.isEmpty, "PATCH must not carry an Idempotency-Key")
    }

    func testSwitchesWriteTheWholeRuleListAndRevertOnFailure() async {
        let fake: FakeDozorSource = FakeDozorSource()
        let store: ProfileStore = ProfileStore(source: fake, user: user, applyLanguage: { (_: String) in })
        await store.load()
        await store.setQuietHours(true)
        XCTAssertTrue(store.quietHoursOn)
        let critical: UserRule? = store.rules.first(where: { (rule: UserRule) -> Bool in rule.severity == "critical" })
        XCTAssertNil(critical?.quietHours, "quiet hours never apply to Critical")
        let saved: [UserRule] = await fake.rulesState
        XCTAssertEqual(saved, store.rules)
        await fake.setNextError(.timeout)
        await store.setWarning(false)
        XCTAssertTrue(store.warningOn, "a refused switch moves back")
        XCTAssertEqual(store.rulesSave, .failed("error.timeout"))
        await store.setWarning(false)
        XCTAssertFalse(store.warningOn)
    }

    func testTogglesLogic() {
        var rules: [UserRule] = []
        rules = NotificationToggles.setSeverity("critical", on: true, in: rules)
        rules = NotificationToggles.setSeverity("critical", on: true, in: rules)
        XCTAssertEqual(rules.count, 1)
        XCTAssertFalse(NotificationToggles.quietHoursOn(in: rules), "only Critical: nothing to quiet")
        rules = NotificationToggles.setSeverity("warning", on: true, in: rules)
        rules = NotificationToggles.setQuietHours(true, timezone: "UTC", in: rules)
        XCTAssertTrue(NotificationToggles.quietHoursOn(in: rules))
        rules = NotificationToggles.setOnlyOnShift(true, in: rules)
        XCTAssertTrue(NotificationToggles.onlyOnShift(in: rules))
        rules = NotificationToggles.setSeverity("warning", on: false, in: rules)
        XCTAssertEqual(rules.map { (rule: UserRule) -> String in rule.severity }, ["critical"])
        XCTAssertFalse(NotificationToggles.onlyOnShift(in: []))
    }

    func testTimeZoneSearch() {
        let all: [String] = TimeZoneCatalog.identifiers()
        XCTAssertTrue(all.contains("Europe/Moscow"))
        XCTAssertEqual(TimeZoneCatalog.filtered("new york", in: all), ["America/New_York"])
        XCTAssertEqual(TimeZoneCatalog.filtered("  ", in: all).count, all.count)
    }

    func testSessionManagerKeepsTheUpdatedUser() throws {
        let vault: SessionVault = SessionVault(keychain: InMemoryKeychain())
        let tokens: MobileTokens = MobileTokens(accessToken: "a", refreshToken: "r", expiresIn: 900)
        try vault.save(StoredSession(user: user, tokens: tokens, savedAt: Date(), serverTarget: ServerTarget.cloud(.ru).storageValue))
        let defaults: UserDefaults = UserDefaults(suiteName: "dev.dozor.tests." + UUID().uuidString)!
        let fake: FakeDozorSource = FakeDozorSource()
        defaults.set(true, forKey: SessionManager.installMarkerKey)
        let manager: SessionManager = SessionManager(vault: vault, defaults: defaults, initialTarget: .cloud(.ru), protectedDataAvailable: true) { (_: ServerTarget) -> DozorSource in fake }
        guard case .signedIn = manager.state else { return XCTFail("restored session expected") }
        let changed: SessionUser = SessionUser(id: user.id, email: user.email, name: "Анна", locale: "en", timezone: "Asia/Tokyo")
        manager.updateUser(changed)
        XCTAssertEqual(manager.state, .signedIn(changed))
        XCTAssertEqual(vault.load()?.user, changed)
        XCTAssertEqual(vault.load()?.tokens.accessToken, "a", "tokens stay as they were")
        manager.updateUser(SessionUser(id: "someone-else", email: "x@y.z", name: nil, locale: "ru", timezone: "UTC"))
        XCTAssertEqual(manager.state, .signedIn(changed), "another user id is ignored")
    }
}
