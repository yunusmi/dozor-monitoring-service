import XCTest
@testable import Dozor

final class OnCallLogicTests: XCTestCase {
    private func date(_ text: String) -> Date {
        return DozorDate.parse(text)!
    }

    private func segment(_ user: String?, _ from: String, _ to: String, source: SegmentSource = .layer, nobody: String? = nil) -> TimelineSegment {
        return TimelineSegment(userID: user, nobody: nobody, startsAt: date(from), endsAt: date(to), source: source)
    }

    // MARK: slots and "who is on call now"

    func testAdjacentSegmentsOfOnePersonAreJoined() {
        let layer: LayerTimeline = LayerTimeline(layerID: "l1", kind: .primary, segments: [
            segment("a", "2026-12-01T00:00:00Z", "2026-12-02T00:00:00Z"),
            segment("a", "2026-12-02T00:00:00Z", "2026-12-03T00:00:00Z"),
            segment("b", "2026-12-03T00:00:00Z", "2026-12-04T00:00:00Z")
        ])
        let slots: [OnCallSlot] = OnCallLogic.slots(of: layer)
        XCTAssertEqual(slots.count, 2)
        XCTAssertEqual(slots[0].userID, "a")
        XCTAssertEqual(slots[0].endsAt, date("2026-12-03T00:00:00Z"))
    }

    func testAnOverrideIsNotJoinedWithTheRotationOfTheSamePerson() {
        let layer: LayerTimeline = LayerTimeline(layerID: "l1", kind: .primary, segments: [
            segment("a", "2026-12-01T00:00:00Z", "2026-12-02T00:00:00Z"),
            segment("a", "2026-12-02T00:00:00Z", "2026-12-03T00:00:00Z", source: .overridden)
        ])
        XCTAssertEqual(OnCallLogic.slots(of: layer).count, 2)
    }

    func testNobodySegmentsAreDroppedAndOrderDoesNotMatter() {
        let layer: LayerTimeline = LayerTimeline(layerID: "l1", kind: .primary, segments: [
            segment("b", "2026-12-03T00:00:00Z", "2026-12-04T00:00:00Z"),
            segment(nil, "2026-12-02T00:00:00Z", "2026-12-03T00:00:00Z", nobody: "all_on_vacation"),
            segment("a", "2026-12-01T00:00:00Z", "2026-12-02T00:00:00Z")
        ])
        let slots: [OnCallSlot] = OnCallLogic.slots(of: layer)
        XCTAssertEqual(slots.map { (slot: OnCallSlot) -> String in slot.userID }, ["a", "b"])
    }

    func testNowTakesPrimaryAndBackupFromDifferentLayers() {
        let timeline: Timeline = Timeline(layers: [
            LayerTimeline(layerID: "s", kind: .secondary, segments: [segment("c", "2026-12-01T00:00:00Z", "2026-12-08T00:00:00Z")]),
            LayerTimeline(layerID: "p", kind: .primary, segments: [segment("a", "2026-12-01T00:00:00Z", "2026-12-08T00:00:00Z")])
        ])
        let now: OnCallNow = OnCallLogic.now(timeline: timeline, at: date("2026-12-03T12:00:00Z"))
        XCTAssertEqual(now.primary?.userID, "a")
        XCTAssertEqual(now.backup?.userID, "c")
        XCTAssertFalse(now.isNobody)
    }

    func testTheSamePersonIsNeverShownInBothLayers() {
        let timeline: Timeline = Timeline(layers: [
            LayerTimeline(layerID: "p", kind: .primary, segments: [segment("a", "2026-12-01T00:00:00Z", "2026-12-08T00:00:00Z")]),
            LayerTimeline(layerID: "s", kind: .secondary, segments: [segment("a", "2026-12-01T00:00:00Z", "2026-12-08T00:00:00Z")])
        ])
        let now: OnCallNow = OnCallLogic.now(timeline: timeline, at: date("2026-12-03T12:00:00Z"))
        XCTAssertEqual(now.primary?.userID, "a")
        XCTAssertNil(now.backup)
    }

    func testNobodyOnCallCarriesTheReason() {
        let timeline: Timeline = Timeline(layers: [
            LayerTimeline(layerID: "p", kind: .primary, segments: [segment(nil, "2026-12-01T00:00:00Z", "2026-12-08T00:00:00Z", nobody: "all_on_vacation")])
        ])
        let now: OnCallNow = OnCallLogic.now(timeline: timeline, at: date("2026-12-03T12:00:00Z"))
        XCTAssertTrue(now.isNobody)
        XCTAssertEqual(now.nobodyReason, "all_on_vacation")
    }

    func testAnEmptyTimelineMeansNobody() {
        let now: OnCallNow = OnCallLogic.now(timeline: Timeline(layers: []), at: date("2026-12-03T12:00:00Z"))
        XCTAssertTrue(now.isNobody)
        XCTAssertEqual(now.nobodyReason, "no_layer")
    }

    func testTheEndOfASegmentBelongsToTheNextOne() {
        let timeline: Timeline = Timeline(layers: [
            LayerTimeline(layerID: "p", kind: .primary, segments: [
                segment("a", "2026-12-01T00:00:00Z", "2026-12-04T07:00:00Z"),
                segment("b", "2026-12-04T07:00:00Z", "2026-12-11T07:00:00Z")
            ])
        ])
        XCTAssertEqual(OnCallLogic.now(timeline: timeline, at: date("2026-12-04T07:00:00Z")).primary?.userID, "b")
        XCTAssertEqual(OnCallLogic.now(timeline: timeline, at: date("2026-12-04T06:59:59Z")).primary?.userID, "a")
    }

    func testNextShiftIsTheRunningOneThenTheComingOne() {
        let timeline: Timeline = Timeline(layers: [
            LayerTimeline(layerID: "p", kind: .primary, segments: [
                segment("me", "2026-12-01T00:00:00Z", "2026-12-04T00:00:00Z"),
                segment("b", "2026-12-04T00:00:00Z", "2026-12-11T00:00:00Z"),
                segment("me", "2026-12-11T00:00:00Z", "2026-12-18T00:00:00Z")
            ])
        ])
        XCTAssertEqual(OnCallLogic.nextShift(for: "me", timeline: timeline, after: date("2026-12-02T00:00:00Z"))?.startsAt, date("2026-12-01T00:00:00Z"))
        XCTAssertEqual(OnCallLogic.nextShift(for: "me", timeline: timeline, after: date("2026-12-05T00:00:00Z"))?.startsAt, date("2026-12-11T00:00:00Z"))
        XCTAssertNil(OnCallLogic.nextShift(for: "me", timeline: timeline, after: date("2026-12-19T00:00:00Z")))
        XCTAssertNil(OnCallLogic.nextShift(for: "stranger", timeline: timeline, after: date("2026-12-02T00:00:00Z")))
    }

    // MARK: days and DST

    func testSpringForwardDayIsTwentyThreeHours() throws {
        let zone: TimeZone = try XCTUnwrap(TimeZone(identifier: "America/New_York"))
        let days: [DayRotation] = OnCallLogic.days(from: date("2026-03-07T15:00:00Z"), count: 3, zone: zone, slots: [])
        XCTAssertEqual(days.count, 3)
        XCTAssertEqual(days[0].dayEnd.timeIntervalSince(days[0].dayStart), 24 * 3600)
        XCTAssertEqual(days[1].dayEnd.timeIntervalSince(days[1].dayStart), 23 * 3600)
        XCTAssertEqual(days[2].dayStart, days[1].dayEnd)
    }

    func testFallBackDayIsTwentyFiveHours() throws {
        let zone: TimeZone = try XCTUnwrap(TimeZone(identifier: "America/New_York"))
        let days: [DayRotation] = OnCallLogic.days(from: date("2026-10-31T15:00:00Z"), count: 3, zone: zone, slots: [])
        XCTAssertEqual(days[1].dayEnd.timeIntervalSince(days[1].dayStart), 25 * 3600)
    }

    func testASlotIsClippedToEachDayItTouches() throws {
        let zone: TimeZone = try XCTUnwrap(TimeZone(identifier: "Europe/Moscow"))
        let slot: OnCallSlot = OnCallSlot(userID: "a", startsAt: date("2026-12-04T07:00:00Z"), endsAt: date("2026-12-06T07:00:00Z"), source: .layer)
        let days: [DayRotation] = OnCallLogic.days(from: date("2026-12-03T10:00:00Z"), count: 4, zone: zone, slots: [slot])
        XCTAssertEqual(days[0].slots.count, 0)
        XCTAssertEqual(days[1].slots.first?.startsAt, slot.startsAt)
        XCTAssertEqual(days[1].slots.first?.endsAt, days[1].dayEnd)
        XCTAssertEqual(days[2].slots.first?.startsAt, days[2].dayStart)
        XCTAssertEqual(days[3].slots.first?.endsAt, slot.endsAt)
    }

    func testTheWindowStartsAtLocalMidnightOfTheScheduleZone() throws {
        let zone: TimeZone = try XCTUnwrap(TimeZone(identifier: "Europe/Moscow"))
        let window: (from: Date, to: Date) = OnCallLogic.window(now: date("2026-12-03T22:00:00Z"), zone: zone, days: 2)
        XCTAssertEqual(window.from, date("2026-12-03T21:00:00Z"))
        XCTAssertEqual(window.to, date("2026-12-05T21:00:00Z"))
    }

    func testTheWindowKeepsLocalMidnightAcrossADstChange() throws {
        let zone: TimeZone = try XCTUnwrap(TimeZone(identifier: "America/New_York"))
        let window: (from: Date, to: Date) = OnCallLogic.window(now: date("2026-03-07T15:00:00Z"), zone: zone, days: 2)
        // 2026-03-07 00:00 EST = 05:00Z; two days later 2026-03-09 00:00 EDT = 04:00Z.
        XCTAssertEqual(window.from, date("2026-03-07T05:00:00Z"))
        XCTAssertEqual(window.to, date("2026-03-09T04:00:00Z"))
    }

    // MARK: formatting in two zones

    func testOffsetLabelFollowsTheDate() throws {
        let zone: TimeZone = try XCTUnwrap(TimeZone(identifier: "America/New_York"))
        XCTAssertEqual(OnCallFormat.offsetLabel(zone: zone, at: date("2026-01-15T12:00:00Z")), "UTC-05:00")
        XCTAssertEqual(OnCallFormat.offsetLabel(zone: zone, at: date("2026-07-15T12:00:00Z")), "UTC-04:00")
        XCTAssertEqual(OnCallFormat.offsetLabel(zone: TimeZone(identifier: "UTC")!, at: date("2026-07-15T12:00:00Z")), "UTC")
        XCTAssertEqual(OnCallFormat.offsetLabel(zone: TimeZone(identifier: "Asia/Kolkata")!, at: date("2026-07-15T12:00:00Z")), "UTC+05:30")
    }

    func testRangeIsWrittenInTheGivenZone() throws {
        let moscow: TimeZone = try XCTUnwrap(TimeZone(identifier: "Europe/Moscow"))
        let utc: TimeZone = try XCTUnwrap(TimeZone(identifier: "UTC"))
        let locale: Locale = Locale(identifier: "en_US")
        let start: Date = date("2026-12-04T07:00:00Z")
        let end: Date = date("2026-12-07T07:00:00Z")
        let inMoscow: String = OnCallFormat.range(start, end, zone: moscow, locale: locale)
        let inUTC: String = OnCallFormat.range(start, end, zone: utc, locale: locale)
        XCTAssertTrue(inMoscow.contains("10:00"), inMoscow)
        XCTAssertTrue(inUTC.contains("07:00"), inUTC)
        XCTAssertTrue(inMoscow.contains("\u{2192}"))
    }

    func testViewerRangeIsHiddenWhenTheOffsetsMatchAndShownWhenTheyDiffer() throws {
        let moscow: TimeZone = try XCTUnwrap(TimeZone(identifier: "Europe/Moscow"))
        let minsk: TimeZone = try XCTUnwrap(TimeZone(identifier: "Europe/Minsk"))
        let yekat: TimeZone = try XCTUnwrap(TimeZone(identifier: "Asia/Yekaterinburg"))
        let start: Date = date("2026-12-04T07:00:00Z")
        let end: Date = date("2026-12-07T07:00:00Z")
        XCTAssertNil(OnCallFormat.viewerRange(start, end, scheduleZone: moscow, viewerZone: minsk))
        let shown: String? = OnCallFormat.viewerRange(start, end, scheduleZone: moscow, viewerZone: yekat, locale: Locale(identifier: "en_US"))
        XCTAssertNotNil(shown)
        XCTAssertTrue(shown?.contains("12:00") ?? false, shown ?? "")
    }

    func testViewerRangeShowsWhenOnlyOneEndCrossesADstChange() throws {
        let newYork: TimeZone = try XCTUnwrap(TimeZone(identifier: "America/New_York"))
        let phoenix: TimeZone = try XCTUnwrap(TimeZone(identifier: "America/Phoenix"))
        // Before 2026-03-08 New York is UTC-5 and Phoenix UTC-7; after it UTC-4 and UTC-7. Never equal here.
        XCTAssertNotNil(OnCallFormat.viewerRange(date("2026-03-07T15:00:00Z"), date("2026-03-09T15:00:00Z"), scheduleZone: newYork, viewerZone: phoenix))
    }

    func testInitialsAndAvatarLetters() {
        XCTAssertEqual(OrgMember.initials(of: "Марк Лебедев"), "МЛ")
        XCTAssertEqual(OrgMember.initials(of: "anna@padelapp.club"), "AP")
        XCTAssertEqual(OrgMember.initials(of: ""), "")
    }

    // MARK: swap validation

    func testSwapValidation() {
        let now: Date = date("2026-12-03T12:00:00Z")
        let start: Date = date("2026-12-05T10:00:00Z")
        let shift: OnCallSlot = OnCallSlot(userID: "x", startsAt: date("2026-12-01T00:00:00Z"), endsAt: date("2027-02-01T00:00:00Z"), source: .layer)
        func check(_ from: Date, _ to: Date, chosen: String? = "x", own: [OnCallSlot]? = nil) -> SwapValidation {
            return SwapValidation.check(start: from, end: to, now: now, chosen: chosen, own: own ?? [shift])
        }
        XCTAssertEqual(check(start, start), .endBeforeStart)
        XCTAssertEqual(check(date("2026-12-01T10:00:00Z"), date("2026-12-02T10:00:00Z")), .inThePast)
        XCTAssertEqual(check(start, start.addingTimeInterval(40 * 86_400)), .tooLong)
        XCTAssertEqual(check(start, start.addingTimeInterval(86_400), chosen: nil), .nobodyChosen)
        XCTAssertEqual(check(start, start.addingTimeInterval(86_400)), .ok)
        XCTAssertNil(SwapValidation.ok.messageKey)
        XCTAssertEqual(SwapValidation.tooLong.messageKey, "swap.error.long")
    }

    func testSwapSliceMustLieInsideOneOwnShift() {
        let now: Date = date("2026-12-03T12:00:00Z")
        let shift: OnCallSlot = OnCallSlot(userID: "me", startsAt: date("2026-12-04T07:00:00Z"), endsAt: date("2026-12-11T07:00:00Z"), source: .layer)
        func check(_ from: String, _ to: String, own: [OnCallSlot]) -> SwapValidation {
            return SwapValidation.check(start: date(from), end: date(to), now: now, chosen: "x", own: own)
        }
        XCTAssertEqual(check("2026-12-05T07:00:00Z", "2026-12-06T07:00:00Z", own: [shift]), .ok)
        XCTAssertEqual(check("2026-12-04T07:00:00Z", "2026-12-11T07:00:00Z", own: [shift]), .ok)
        XCTAssertEqual(check("2026-12-04T06:00:00Z", "2026-12-06T07:00:00Z", own: [shift]), .outsideShift)
        XCTAssertEqual(check("2026-12-10T07:00:00Z", "2026-12-12T07:00:00Z", own: [shift]), .outsideShift)
        XCTAssertEqual(check("2026-12-05T07:00:00Z", "2026-12-06T07:00:00Z", own: []), .outsideShift)
        XCTAssertEqual(SwapValidation.outsideShift.messageKey, "swap.error.shift")
    }

    func testOffsetSpanShowsBothOffsetsAcrossADstChange() throws {
        let zone: TimeZone = try XCTUnwrap(TimeZone(identifier: "America/New_York"))
        XCTAssertEqual(OnCallFormat.offsetSpan(zone: zone, start: date("2026-03-07T15:00:00Z"), end: date("2026-03-09T15:00:00Z")), "UTC-05:00 \u{2192} UTC-04:00")
        XCTAssertEqual(OnCallFormat.offsetSpan(zone: zone, start: date("2026-03-10T15:00:00Z"), end: date("2026-03-12T15:00:00Z")), "UTC-04:00")
    }

    func testEmptyPrimaryKeepsItsReasonWhenABackupExists() {
        let timeline: Timeline = Timeline(layers: [
            LayerTimeline(layerID: "p", kind: .primary, segments: [segment(nil, "2026-12-01T00:00:00Z", "2026-12-08T00:00:00Z", nobody: "all_on_vacation")]),
            LayerTimeline(layerID: "s", kind: .secondary, segments: [segment("c", "2026-12-01T00:00:00Z", "2026-12-08T00:00:00Z")])
        ])
        let now: OnCallNow = OnCallLogic.now(timeline: timeline, at: date("2026-12-03T12:00:00Z"))
        XCTAssertNil(now.primary)
        XCTAssertEqual(now.backup?.userID, "c")
        XCTAssertEqual(now.nobodyReason, "all_on_vacation")
        XCTAssertFalse(now.isNobody)
    }

    func testNoReasonIsInventedOutsideTheLoadedWindow() {
        let timeline: Timeline = Timeline(layers: [
            LayerTimeline(layerID: "p", kind: .primary, segments: [segment("a", "2026-12-01T00:00:00Z", "2026-12-08T00:00:00Z")])
        ])
        let now: OnCallNow = OnCallLogic.now(timeline: timeline, at: date("2026-12-20T12:00:00Z"))
        XCTAssertTrue(now.isNobody)
        XCTAssertNil(now.nobodyReason)
    }
}
