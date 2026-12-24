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
final class ActionKeysTests: XCTestCase {
    private func server(_ status: Int, _ code: String) -> APIError {
        return APIError.server(status: status, code: code, message: "", field: nil)
    }

    func testKeyIsKeptOrDroppedByOutcome() {
        let keep: [APIError] = [
            server(500, "internal"), server(503, "unavailable"), server(408, "timeout"), server(409, "idempotency_in_progress"),
            .invalidResponse, .offline, .timeout, .transport, .rateLimited(retryAfter: nil)
        ]
        let drop: [APIError] = [
            server(400, "validation_failed"), server(403, "forbidden"), server(404, "not_found"),
            server(409, "conflict"), server(409, "idempotency_conflict"), server(422, "validation_failed")
        ]
        let keys: ActionKeys = ActionKeys(make: { "k" })
        for error in keep {
            _ = keys.key(for: "a")
            keys.settle("a", error: error)
            XCTAssertTrue(keys.hasKey(for: "a"), "must keep the key after " + String(describing: error))
        }
        for error in drop {
            _ = keys.key(for: "a")
            keys.settle("a", error: error)
            XCTAssertFalse(keys.hasKey(for: "a"), "must drop the key after " + String(describing: error))
        }
        _ = keys.key(for: "a")
        keys.settle("a", error: nil)
        XCTAssertFalse(keys.hasKey(for: "a"))
    }

    func testInProgressHasItsOwnMessage() {
        XCTAssertEqual(server(409, "idempotency_in_progress").messageKey, "error.idempotency_in_progress")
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
        // environments are reloaded first; the services call is the second.
        await fake.setNextErrorAfter(calls: 1, .timeout)
        await store.refresh()
        XCTAssertEqual(store.loadState, .loaded)
        XCTAssertTrue(store.isStale)
        XCTAssertEqual(store.services.count, 8)
    }

    func testEnvironmentsAreReloadedAndAFailedReloadKeepsTheKnownOnes() async {
        let fake: FakeDozorSource = FakeDozorSource()
        let store: ServicesStore = ServicesStore(source: fake, clock: DozorClock.fixed(frozen))
        await store.refresh()
        await store.refresh()
        let calls: [String] = await fake.calls
        XCTAssertEqual(calls.filter { (name: String) -> Bool in name == "environments" }.count, 2)
        await fake.setNextError(.offline)
        await store.refresh()
        XCTAssertEqual(store.environments.count, 3)
        XCTAssertEqual(store.services.count, 8)
        XCTAssertFalse(store.isStale)
    }

    func testTruncatedListIsReported() async {
        let store: ServicesStore = ServicesStore(source: FakeDozorSource(), clock: DozorClock.fixed(frozen))
        await store.refresh()
        XCTAssertFalse(store.isTruncated)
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

    func testSilenceRetryKeepsTheKeyAndTheFrozenBody() async {
        let fake: FakeDozorSource = FakeDozorSource()
        let counter: KeyCounter = KeyCounter()
        let manual: ManualClock = ManualClock(frozen)
        let service: Service = Service(id: FakeDozorSource.demoServiceID(0), name: "gateway", type: "http", ownerTeam: nil, envs: [])
        let detail: ServiceDetailStore = ServiceDetailStore(service: service, state: .critical, envID: nil, source: fake, keys: ActionKeys(make: { counter.next() }), clock: manual.clock)
        await fake.setNextError(.offline)
        await detail.silence()
        XCTAssertEqual(detail.silenceState, .failed("error.offline"))
        // Time passes between the tries: the window must not move, or the server would see another body under the same key.
        manual.advance(by: 90)
        await detail.silence()
        XCTAssertEqual(detail.silenceState, .done)
        let keys: [String] = await fake.keys
        XCTAssertEqual(keys, ["key-1", "key-1"])
        let plans: [SilencePlan] = await fake.silences.map { (item: (serviceID: String, plan: SilencePlan)) -> SilencePlan in item.plan }
        XCTAssertEqual(plans.count, 1)
        XCTAssertEqual(plans.first?.startsAt, frozen)
        XCTAssertEqual(detail.silencedUntil, frozen.addingTimeInterval(3600))
    }

    func testSilenceWithAPlanInThePastGetsAFreshKeyAndWindow() async {
        let fake: FakeDozorSource = FakeDozorSource()
        let counter: KeyCounter = KeyCounter()
        let manual: ManualClock = ManualClock(frozen)
        let service: Service = Service(id: FakeDozorSource.demoServiceID(0), name: "gateway", type: "http", ownerTeam: nil, envs: [])
        let detail: ServiceDetailStore = ServiceDetailStore(service: service, state: nil, envID: nil, source: fake, keys: ActionKeys(make: { counter.next() }), clock: manual.clock)
        await fake.setNextError(.offline)
        await detail.silence()
        manual.advance(by: 2 * 3600)
        await detail.silence()
        let keys: [String] = await fake.keys
        XCTAssertEqual(keys, ["key-1", "key-2"])
        XCTAssertEqual(detail.silencedUntil, frozen.addingTimeInterval(2 * 3600 + 3600))
    }

    func testSilencedServiceCannotBeSilencedAgain() async {
        let fake: FakeDozorSource = FakeDozorSource()
        let service: Service = Service(id: FakeDozorSource.demoServiceID(0), name: "gateway", type: "http", ownerTeam: nil, envs: [])
        let detail: ServiceDetailStore = ServiceDetailStore(service: service, state: .critical, envID: nil, source: fake, clock: DozorClock.fixed(frozen))
        XCTAssertEqual(detail.proposedEnd(), frozen.addingTimeInterval(3600))
        await detail.silence()
        await detail.silence()
        let calls: [String] = await fake.calls
        XCTAssertEqual(calls.filter { (name: String) -> Bool in name == "silenceService" }.count, 1)
        XCTAssertNotNil(detail.silencedUntil)
    }

    func testFakeRefusesAKeyReusedWithAnotherBody() async throws {
        let fake: FakeDozorSource = FakeDozorSource()
        let one: SilencePlan = SilencePlan.make(now: frozen, minutes: 60, title: "t")
        let other: SilencePlan = SilencePlan.make(now: frozen.addingTimeInterval(5), minutes: 60, title: "t")
        try await fake.silenceService(serviceID: "s", plan: one, idempotencyKey: "k")
        try await fake.silenceService(serviceID: "s", plan: one, idempotencyKey: "k")
        do {
            try await fake.silenceService(serviceID: "s", plan: other, idempotencyKey: "k")
            XCTFail("a changed body under one key must be refused")
        } catch let error as APIError {
            XCTAssertEqual(error.code, "idempotency_conflict")
        }
        let stored: Int = await fake.silences.count
        XCTAssertEqual(stored, 1)
    }

    func testSilenceDropsTheKeyAfterADefiniteRefusal() async {
        let fake: FakeDozorSource = FakeDozorSource()
        let counter: KeyCounter = KeyCounter()
        let service: Service = Service(id: "s", name: "x", type: "http", ownerTeam: nil, envs: [])
        let detail: ServiceDetailStore = ServiceDetailStore(service: service, state: nil, envID: nil, source: fake, keys: ActionKeys(make: { counter.next() }), clock: DozorClock.fixed(frozen))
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
        let own: OnCallSlot = OnCallSlot(userID: FakeDozorSource.demoUserID, startsAt: frozen, endsAt: frozen.addingTimeInterval(20 * 86_400), source: .layer)
        let model: SwapViewModel = SwapViewModel(scheduleID: FakeDozorSource.demoScheduleID, scheduleZone: TimeZone(identifier: "Europe/Moscow")!, start: start, end: start.addingTimeInterval(86_400), source: fake, ownSlots: [own], clock: DozorClock.fixed(frozen), keys: ActionKeys(make: { counter.next() }))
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

    func testSwapOutsideMyShiftIsRefusedBeforeTheCall() async {
        let fake: FakeDozorSource = makeFake()
        let model: SwapViewModel = makeSwap(fake, counter: KeyCounter())
        model.chosenID = FakeDozorSource.demoOrgMembers[1].userID
        model.end = frozen.addingTimeInterval(40 * 86_400)
        await model.send()
        XCTAssertEqual(model.sendState, .idle)
        let calls: [String] = await fake.calls
        XCTAssertFalse(calls.contains("createSwapRequest"))
    }

    func testActionNameUsesTheFormattedInstants() {
        let model: SwapViewModel = makeSwap(makeFake(), counter: KeyCounter())
        XCTAssertTrue(model.actionName.contains(DozorDate.format(model.start)))
        XCTAssertTrue(model.actionName.contains(DozorDate.format(model.end)))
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
    private let user: SessionUser = SessionUser(id: FakeDozorSource.demoUserID, email: "demo@dozor.test", name: nil, locale: "ru", timezone: "Europe/Moscow")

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

    func testReloadKeepsDirtyDraftsAndEditingClearsSaved() async {
        let store: ProfileStore = ProfileStore(source: FakeDozorSource(), user: user, applyLanguage: { (_: String) in })
        await store.load()
        store.nameDraft = "Анна"
        await store.load()
        XCTAssertEqual(store.nameDraft, "Анна", "a reload must not throw typing away")
        await store.saveProfile()
        XCTAssertEqual(store.profileSave, .saved)
        store.timezoneDraft = "Asia/Tokyo"
        XCTAssertEqual(store.profileSave, .idle, "a further edit clears the saved mark")
    }

    func testQuietSwitchExplainsItselfWhenOnlyCriticalExists() async {
        let store: ProfileStore = ProfileStore(source: FakeDozorSource(), user: user, applyLanguage: { (_: String) in })
        await store.load()
        await store.setWarning(false)
        await store.setQuietHours(true)
        XCTAssertEqual(store.rulesHint, "profile.notif.quiet.none")
        XCTAssertFalse(store.quietHoursOn)
    }

    func testTurningWarningBackOnInheritsShiftAndQuietHoursAndRestoresSteps() async {
        let fake: FakeDozorSource = FakeDozorSource()
        let store: ProfileStore = ProfileStore(source: fake, user: user, applyLanguage: { (_: String) in })
        await store.load()
        await store.setQuietHours(true)
        await store.setWarning(false)
        await store.setWarning(true)
        let warning: UserRule? = store.rules.first(where: { (rule: UserRule) -> Bool in rule.severity == "warning" })
        XCTAssertEqual(warning?.onlyOnShift, true)
        XCTAssertEqual(warning?.quietHours?.from, "00:00", "quiet hours of the day come back")
        let critical: UserRule = NotificationToggles.defaultRule(severity: "critical")
        let withTelegram: UserRule = UserRule(severity: "warning", steps: [NotificationStep(channel: "telegram", delaySeconds: 120)], quietHours: nil, onlyOnShift: false)
        let restored: [UserRule] = NotificationToggles.setSeverity("warning", on: true, in: [critical], restoring: withTelegram)
        XCTAssertEqual(restored.last?.steps.first?.channel, "telegram")
        XCTAssertNil(restored.last?.quietHours)
        let criticalAgain: [UserRule] = NotificationToggles.setSeverity("critical", on: true, in: [UserRule(severity: "warning", steps: withTelegram.steps, quietHours: QuietHours(from: "00:00", to: "08:00", timezone: nil), onlyOnShift: true)])
        XCTAssertNil(criticalAgain.last?.quietHours, "quiet hours never apply to Critical")
        XCTAssertEqual(criticalAgain.last?.onlyOnShift, true)
    }

    func testRuleWithoutStepsIsNotWritable() throws {
        let rules: UserRules = try JSONDecoder().decode(UserRules.self, from: Data(#"{"rules":[{"severity":"warning","quiet_hours":null,"only_on_shift":false}]}"#.utf8))
        XCTAssertTrue(rules.rules[0].stepsMissing)
        XCTAssertFalse(rules.rules[0].isWritable)
        XCTAssertTrue(NotificationToggles.defaultRule(severity: "critical").isWritable)
    }

    func testRulesLoadFailureShowsARetryStateThenLoads() async {
        let fake: FakeDozorSource = FakeDozorSource()
        let store: ProfileStore = ProfileStore(source: fake, user: user, applyLanguage: { (_: String) in })
        await fake.setNextErrorAfter(calls: 1, .offline)
        await store.load()
        XCTAssertEqual(store.rulesLoadState, .failed("error.offline"))
        XCTAssertFalse(store.rulesLoaded)
        await store.load()
        XCTAssertEqual(store.rulesLoadState, .loaded)
        XCTAssertTrue(store.rulesLoaded)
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
