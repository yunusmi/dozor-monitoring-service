import XCTest

// Pure widget rules (M10). The sources are compiled into this bundle directly: no @testable import.
final class WidgetLogicTests: XCTestCase {
    private let base: Date = Date(timeIntervalSince1970: 1_800_000_000)

    // MARK: ahead (on-call "через …")

    func testAheadUnderAMinuteIsSoon() {
        XCTAssertEqual(WidgetLogic.ahead(seconds: 0), WidgetSpan(unit: .soon, value: 0))
        XCTAssertEqual(WidgetLogic.ahead(seconds: 59), WidgetSpan(unit: .soon, value: 0))
    }

    func testAheadMinutesRoundUp() {
        XCTAssertEqual(WidgetLogic.ahead(seconds: 60), WidgetSpan(unit: .minutes, value: 1))
        XCTAssertEqual(WidgetLogic.ahead(seconds: 61), WidgetSpan(unit: .minutes, value: 2))
        XCTAssertEqual(WidgetLogic.ahead(seconds: 40 * 60), WidgetSpan(unit: .minutes, value: 40))
        XCTAssertEqual(WidgetLogic.ahead(seconds: 90 * 60 - 1), WidgetSpan(unit: .minutes, value: 90))
    }

    func testAheadHoursAndDaysRoundToNearest() {
        XCTAssertEqual(WidgetLogic.ahead(seconds: 90 * 60), WidgetSpan(unit: .hours, value: 2))
        XCTAssertEqual(WidgetLogic.ahead(seconds: 5 * 3600 + 20 * 60), WidgetSpan(unit: .hours, value: 5))
        XCTAssertEqual(WidgetLogic.ahead(seconds: 36 * 3600 - 1), WidgetSpan(unit: .hours, value: 36))
        XCTAssertEqual(WidgetLogic.ahead(seconds: 36 * 3600), WidgetSpan(unit: .days, value: 2))
        XCTAssertEqual(WidgetLogic.ahead(seconds: 2 * 86_400 + 3600), WidgetSpan(unit: .days, value: 2))
    }

    // MARK: age ("14 мин")

    func testAgeRoundsDown() {
        XCTAssertEqual(WidgetLogic.age(seconds: -5), WidgetSpan(unit: .soon, value: 0))
        XCTAssertEqual(WidgetLogic.age(seconds: 30), WidgetSpan(unit: .soon, value: 0))
        XCTAssertEqual(WidgetLogic.age(seconds: 14 * 60 + 59), WidgetSpan(unit: .minutes, value: 14))
        XCTAssertEqual(WidgetLogic.age(seconds: 9 * 3600 + 3000), WidgetSpan(unit: .hours, value: 9))
        XCTAssertEqual(WidgetLogic.age(seconds: 3 * 86_400 + 1), WidgetSpan(unit: .days, value: 3))
    }

    // MARK: on call

    func testOnCallStateWithoutDataIsStale() {
        XCTAssertEqual(WidgetLogic.onCallState(nil, now: base), .stale)
    }

    func testOnCallStateWithoutShiftIsNoShift() {
        let data: WidgetOnCallData = WidgetOnCallData(onCallNow: false, at: nil, timeZone: "UTC", updatedAt: base)
        XCTAssertEqual(WidgetLogic.onCallState(data, now: base), .noShift)
    }

    func testOnCallStateNowAndNext() {
        let end: Date = base.addingTimeInterval(3600)
        let now: WidgetOnCallData = WidgetOnCallData(onCallNow: true, at: end, timeZone: "UTC", updatedAt: base)
        XCTAssertEqual(WidgetLogic.onCallState(now, now: base), .now(until: end))
        let next: WidgetOnCallData = WidgetOnCallData(onCallNow: false, at: end, timeZone: "UTC", updatedAt: base)
        XCTAssertEqual(WidgetLogic.onCallState(next, now: base), .next(at: end))
    }

    func testOnCallStateIsStaleOnceTheDateHasPassed() {
        let data: WidgetOnCallData = WidgetOnCallData(onCallNow: false, at: base, timeZone: "UTC", updatedAt: base)
        XCTAssertEqual(WidgetLogic.onCallState(data, now: base), .stale)
        XCTAssertEqual(WidgetLogic.onCallState(data, now: base.addingTimeInterval(1)), .stale)
    }

    // MARK: incidents tile

    private func candidate(_ number: Int, critical: Bool, untaken: Bool, minutesAgo: Double) -> WidgetIncidentCandidate {
        return WidgetIncidentCandidate(number: number, title: "INC " + String(number), critical: critical, untaken: untaken, startedAt: base.addingTimeInterval(-minutesAgo * 60))
    }

    func testIncidentsDataPrefersUntakenCriticalOverNewerWarning() {
        let open: [WidgetIncidentCandidate] = [
            candidate(3, critical: false, untaken: true, minutesAgo: 1),
            candidate(2, critical: true, untaken: true, minutesAgo: 30),
            candidate(1, critical: true, untaken: false, minutesAgo: 60),
        ]
        let data: WidgetIncidentsData = WidgetLogic.incidentsData(open: open, updatedAt: base)
        XCTAssertEqual(data.openCount, 3)
        XCTAssertEqual(data.untakenCount, 2)
        XCTAssertEqual(data.top?.number, 2)
        XCTAssertEqual(data.top?.untaken, true)
        XCTAssertEqual(data.updatedAt, base)
    }

    func testIncidentsDataPicksNewestUntakenWhenNoCritical() {
        let open: [WidgetIncidentCandidate] = [
            candidate(5, critical: false, untaken: true, minutesAgo: 50),
            candidate(6, critical: false, untaken: true, minutesAgo: 5),
        ]
        XCTAssertEqual(WidgetLogic.incidentsData(open: open, updatedAt: base).top?.number, 6)
    }

    func testIncidentsDataFallsBackToNewestOpenWhenAllTaken() {
        let open: [WidgetIncidentCandidate] = [
            candidate(7, critical: true, untaken: false, minutesAgo: 90),
            candidate(8, critical: false, untaken: false, minutesAgo: 10),
        ]
        let data: WidgetIncidentsData = WidgetLogic.incidentsData(open: open, updatedAt: base)
        XCTAssertEqual(data.untakenCount, 0)
        XCTAssertEqual(data.top?.number, 8)
    }

    func testIncidentsDataWithNothingOpen() {
        let data: WidgetIncidentsData = WidgetLogic.incidentsData(open: [], updatedAt: base)
        XCTAssertEqual(data.openCount, 0)
        XCTAssertEqual(data.untakenCount, 0)
        XCTAssertNil(data.top)
    }

    // MARK: services rows

    func testWorstRowsComeFirstAndKeepOrderInsideAGroup() {
        let rows: [WidgetServiceRow] = [
            WidgetServiceRow(name: "a", health: .ok, detail: nil),
            WidgetServiceRow(name: "b", health: .degraded, detail: nil),
            WidgetServiceRow(name: "c", health: .down, detail: "503"),
            WidgetServiceRow(name: "d", health: .ok, detail: nil),
            WidgetServiceRow(name: "e", health: .down, detail: nil),
        ]
        let names: [String] = WidgetLogic.worstRows(rows).map { (row: WidgetServiceRow) -> String in row.name }
        XCTAssertEqual(names, ["c", "e", "b"])
        let all: [String] = WidgetLogic.worstRows(rows, limit: 10).map { (row: WidgetServiceRow) -> String in row.name }
        XCTAssertEqual(all, ["c", "e", "b", "a", "d"])
        XCTAssertTrue(WidgetLogic.worstRows(rows, limit: 0).isEmpty)
    }

    // MARK: staleness, zones, entries

    func testStaleAfterTenMinutes() {
        XCTAssertFalse(WidgetLogic.isStale(updatedAt: base, now: base.addingTimeInterval(600)))
        XCTAssertTrue(WidgetLogic.isStale(updatedAt: base, now: base.addingTimeInterval(601)))
    }

    func testOffsetLabel() {
        XCTAssertEqual(WidgetLogic.offsetLabel(seconds: 0), "UTC")
        XCTAssertEqual(WidgetLogic.offsetLabel(seconds: 3 * 3600), "UTC+3")
        XCTAssertEqual(WidgetLogic.offsetLabel(seconds: 5 * 3600 + 1800), "UTC+5:30")
        XCTAssertEqual(WidgetLogic.offsetLabel(seconds: -3 * 3600), "UTC-3")
    }

    func testZoneNoteOnlyWhenOffsetsDiffer() {
        let moscow: TimeZone = TimeZone(identifier: "Europe/Moscow")!
        let utc: TimeZone = TimeZone(identifier: "UTC")!
        XCTAssertNil(WidgetLogic.zoneNote(schedule: moscow, device: moscow, at: base))
        XCTAssertEqual(WidgetLogic.zoneNote(schedule: moscow, device: utc, at: base), "UTC+3")
    }

    func testEntryDates() {
        let dates: [Date] = WidgetLogic.entryDates(from: base, step: 600, count: 3)
        XCTAssertEqual(dates, [base, base.addingTimeInterval(600), base.addingTimeInterval(1200)])
        XCTAssertEqual(WidgetLogic.entryDates(from: base, step: 600, count: 0), [base])
    }
    // MARK: on call across schedules

    private func shift(_ startHours: Double, _ endHours: Double) -> WidgetShiftInput {
        return WidgetShiftInput(startsAt: base.addingTimeInterval(startHours * 3600), endsAt: base.addingTimeInterval(endHours * 3600))
    }

    private func schedule(_ zone: String, listsMe: Bool = true, _ shifts: [WidgetShiftInput]?) -> WidgetScheduleInput {
        return WidgetScheduleInput(timeZone: zone, listsMe: listsMe, myShifts: shifts)
    }

    func testOnCallDecisionWithoutSchedulesRemovesThePart() {
        XCTAssertEqual(WidgetLogic.onCallDecision(schedules: [], now: base), .publish(nil))
    }

    func testOnCallDecisionWhenNoScheduleListsMe() {
        let decision: WidgetOnCallDecision = WidgetLogic.onCallDecision(schedules: [schedule("Europe/Moscow", listsMe: false, [shift(1, 2)])], now: base)
        XCTAssertEqual(decision, .publish(WidgetOnCallData(onCallNow: false, at: nil, timeZone: "Europe/Moscow", updatedAt: base)))
    }

    func testOnCallDecisionPicksTheEarliestNextShiftAcrossSchedules() {
        let decision: WidgetOnCallDecision = WidgetLogic.onCallDecision(schedules: [
            schedule("Europe/Moscow", [shift(48, 56)]),
            schedule("Asia/Almaty", [shift(-10, -2), shift(20, 28)]),
            schedule("UTC", listsMe: false, [shift(1, 2)]),
        ], now: base)
        XCTAssertEqual(decision, .publish(WidgetOnCallData(onCallNow: false, at: base.addingTimeInterval(20 * 3600), timeZone: "Asia/Almaty", updatedAt: base)))
    }

    func testOnCallDecisionPrefersTheRunningShift() {
        let decision: WidgetOnCallDecision = WidgetLogic.onCallDecision(schedules: [
            schedule("UTC", [shift(1, 2)]),
            schedule("Europe/Moscow", [shift(-1, 7)]),
        ], now: base)
        XCTAssertEqual(decision, .publish(WidgetOnCallData(onCallNow: true, at: base.addingTimeInterval(7 * 3600), timeZone: "Europe/Moscow", updatedAt: base)))
    }

    func testOnCallDecisionShiftBoundaries() {
        XCTAssertTrue(WidgetLogic.isRunning(shift(0, 1), now: base))
        XCTAssertFalse(WidgetLogic.isRunning(shift(-1, 0), now: base))
        XCTAssertNil(WidgetLogic.currentOrNext([shift(-2, 0)], now: base))
    }

    func testOnCallDecisionNeverClaimsNoShiftWhenAScheduleFailed() {
        let decision: WidgetOnCallDecision = WidgetLogic.onCallDecision(schedules: [
            schedule("UTC", []),
            schedule("Europe/Moscow", nil),
        ], now: base)
        XCTAssertEqual(decision, .keep)
    }

    func testOnCallDecisionUsesALoadedShiftEvenWhenAnotherScheduleFailed() {
        let decision: WidgetOnCallDecision = WidgetLogic.onCallDecision(schedules: [
            schedule("UTC", nil),
            schedule("Europe/Moscow", [shift(3, 9)]),
        ], now: base)
        XCTAssertEqual(decision, .publish(WidgetOnCallData(onCallNow: false, at: base.addingTimeInterval(3 * 3600), timeZone: "Europe/Moscow", updatedAt: base)))
    }

    func testOnCallDecisionNoShiftWhenEverythingLoaded() {
        let decision: WidgetOnCallDecision = WidgetLogic.onCallDecision(schedules: [
            schedule("Europe/Moscow", [shift(-5, -1)]),
            schedule("UTC", []),
        ], now: base)
        XCTAssertEqual(decision, .publish(WidgetOnCallData(onCallNow: false, at: nil, timeZone: "Europe/Moscow", updatedAt: base)))
    }
}
