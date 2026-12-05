import XCTest
@testable import Dozor

/// The pure part of the incident Live Activity (M9): what it shows, when it starts, updates and ends.
final class IncidentActivityLogicTests: XCTestCase {
    typealias State = IncidentActivityAttributes.ContentState

    let now: Date = Date(timeIntervalSince1970: 1_800_000_000)

    private func triggered(in seconds: TimeInterval?) -> State {
        return State(status: "triggered", escalateAt: seconds.map { (s: TimeInterval) -> Double in now.addingTimeInterval(s).timeIntervalSince1970 }, escalationLevel: 0)
    }

    func testPhases() {
        XCTAssertEqual(IncidentActivityLogic.phase(triggered(in: 252), now: now), .counting(until: now.addingTimeInterval(252)))
        XCTAssertEqual(IncidentActivityLogic.phase(triggered(in: -1), now: now), .escalating)
        XCTAssertEqual(IncidentActivityLogic.phase(triggered(in: nil), now: now), .waiting)
        XCTAssertEqual(IncidentActivityLogic.phase(State(status: "acknowledged", escalateAt: nil, escalationLevel: 0), now: now), .taken)
        XCTAssertEqual(IncidentActivityLogic.phase(State(status: "resolved", escalateAt: nil, escalationLevel: 0), now: now), .resolved)
        XCTAssertEqual(IncidentActivityLogic.phase(State(status: "snoozed", escalateAt: nil, escalationLevel: 0), now: now), .waiting, "unknown status reads as open")
    }

    func testStartOnlyWhereAllowedAndForAnUntakenIncident() {
        let counting: State = triggered(in: 300)
        XCTAssertEqual(IncidentActivityLogic.decide(existing: nil, incoming: counting, critical: true, mayStart: true, now: now), .start(counting))
        XCTAssertEqual(IncidentActivityLogic.decide(existing: nil, incoming: counting, critical: true, mayStart: false, now: now), .none, "background or list refresh never starts")
        XCTAssertEqual(IncidentActivityLogic.decide(existing: nil, incoming: counting, critical: false, mayStart: true, now: now), .start(counting), "a warning with a pending escalation")
        XCTAssertEqual(IncidentActivityLogic.decide(existing: nil, incoming: triggered(in: nil), critical: false, mayStart: true, now: now), .none, "a warning without escalation stays a notification")
        XCTAssertEqual(IncidentActivityLogic.decide(existing: nil, incoming: triggered(in: nil), critical: true, mayStart: true, now: now), .start(triggered(in: nil)))
        let taken: State = State(status: "acknowledged", escalateAt: nil, escalationLevel: 0)
        XCTAssertEqual(IncidentActivityLogic.decide(existing: nil, incoming: taken, critical: true, mayStart: true, now: now), .none)
    }

    func testUpdateAndEnd() {
        let running: State = triggered(in: 300)
        let escalated: State = State(status: "triggered", escalateAt: now.addingTimeInterval(1800).timeIntervalSince1970, escalationLevel: 1)
        XCTAssertEqual(IncidentActivityLogic.decide(existing: running, incoming: escalated, critical: true, mayStart: false, now: now), .update(escalated))
        XCTAssertEqual(IncidentActivityLogic.decide(existing: running, incoming: running, critical: true, mayStart: false, now: now), .none)
        let taken: State = State(status: "acknowledged", escalateAt: nil, escalationLevel: 1)
        XCTAssertEqual(IncidentActivityLogic.decide(existing: running, incoming: taken, critical: true, mayStart: false, now: now), .end(taken, immediately: false))
        let resolved: State = State(status: "resolved", escalateAt: nil, escalationLevel: 1)
        XCTAssertEqual(IncidentActivityLogic.decide(existing: running, incoming: resolved, critical: true, mayStart: false, now: now), .end(resolved, immediately: true))
    }

    func testStaleDateIsTheEscalationMoment() {
        XCTAssertEqual(IncidentActivityLogic.staleDate(triggered(in: 60), now: now), now.addingTimeInterval(60))
        XCTAssertNil(IncidentActivityLogic.staleDate(triggered(in: nil), now: now))
        XCTAssertNil(IncidentActivityLogic.staleDate(triggered(in: -5), now: now))
    }

    func testOverflowEndsTheOldest() {
        XCTAssertEqual(IncidentActivityLogic.overflow(running: [], adding: "a"), [])
        XCTAssertEqual(IncidentActivityLogic.overflow(running: ["a", "b"], adding: "c"), [])
        XCTAssertEqual(IncidentActivityLogic.overflow(running: ["a", "b", "c"], adding: "d"), ["a"])
        XCTAssertEqual(IncidentActivityLogic.overflow(running: ["a", "b", "c"], adding: "b"), [], "the same incident is not counted twice")
    }

    func testOnlyRunningIncidentsOutsideTheListAreFetchedAtMostThree() {
        XCTAssertEqual(IncidentActivityLogic.idsToFetch(running: [], loaded: []), [])
        XCTAssertEqual(IncidentActivityLogic.idsToFetch(running: ["a", "b"], loaded: ["a"]), ["b"])
        XCTAssertEqual(IncidentActivityLogic.idsToFetch(running: ["a", "b", "c", "d"], loaded: []), ["a", "b", "c"])
        XCTAssertEqual(IncidentActivityLogic.idsToFetch(running: ["a", "a", "b"], loaded: []), ["a", "b"], "one fetch per incident")
        XCTAssertEqual(IncidentActivityLogic.idsToFetch(running: ["a", "b"], loaded: ["a", "b"]), [])
    }

    func testContentStateUsesSnakeCaseAndUnixSeconds() throws {
        // The shape a future `liveactivity` push would carry in `content-state`.
        let json: String = #"{"status": "triggered", "escalate_at": 1800000252, "escalation_level": 2}"#
        let state: State = try JSONDecoder().decode(State.self, from: Data(json.utf8))
        XCTAssertEqual(state.escalateDate, now.addingTimeInterval(252))
        XCTAssertEqual(state.escalationLevel, 2)
        let minimal: State = try JSONDecoder().decode(State.self, from: Data(#"{"status": "resolved"}"#.utf8))
        XCTAssertNil(minimal.escalateAt)
        let attributes: IncidentActivityAttributes = try JSONDecoder().decode(
            IncidentActivityAttributes.self,
            from: Data(#"{"incident_id": "abc", "number": 147, "title": "gateway", "critical": true}"#.utf8)
        )
        XCTAssertEqual(attributes.displayNumber, "INC-147")
        XCTAssertEqual(attributes.url?.absoluteString, "dozor://incidents/abc")
    }

    func testStateFromAPushAndFromAnIncident() throws {
        let at: Date = now.addingTimeInterval(90)
        let push: IncidentPush = IncidentPush(
            incidentID: PushPayloadTests.incidentID, number: 147, severity: .critical, title: "gateway", envID: nil,
            escalateAt: at, actionToken: PushPayloadTests.token, escalationLevel: 1, event: nil, interruption: .critical, category: "INCIDENT"
        )
        XCTAssertEqual(State(push: push), State(status: "triggered", escalateAt: at.timeIntervalSince1970, escalationLevel: 1))
        let attributes: IncidentActivityAttributes = IncidentActivityAttributes(push: push)
        XCTAssertTrue(attributes.critical)
        XCTAssertEqual(attributes.incidentID, PushPayloadTests.incidentID)
        // The deep link of the activity is one the app understands.
        XCTAssertEqual(try DeepLinkParser.parse(url: XCTUnwrap(attributes.url)), .incident(id: PushPayloadTests.incidentID))

        let recovery: IncidentPush = IncidentPush(
            incidentID: PushPayloadTests.incidentID, number: 147, severity: .critical, title: "gateway", envID: nil,
            escalateAt: nil, actionToken: nil, escalationLevel: nil, event: nil, interruption: .active, category: nil
        )
        XCTAssertNil(State(push: recovery), "a push without a token says nothing about the state")

        let incident: Incident = try APIClient.decode(Incident.self, from: Data(PushActionTests.incidentJSON.utf8))
        XCTAssertEqual(State(incident: incident), State(status: "acknowledged", escalateAt: nil, escalationLevel: 0))
    }
}
