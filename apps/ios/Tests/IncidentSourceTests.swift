import XCTest
@testable import Dozor

private let incidentJSON: String = """
{
  "id": "11111111-1111-4111-8111-111111111111",
  "number": 147,
  "env_id": "22222222-2222-4222-8222-222222222222",
  "root_check_id": null,
  "root_service_id": "33333333-3333-4333-8333-333333333333",
  "severity": "critical",
  "status": "triggered",
  "title": "gateway: /health 503",
  "started_at": "2026-12-01T10:00:00+03:00",
  "acked_at": null,
  "acked_by": null,
  "resolved_at": null,
  "escalated": false,
  "last_notified_at": "2026-12-01T10:00:05.123456789Z",
  "policy_id": null,
  "escalate_at": "2026-12-01T10:05:00.5Z",
  "escalation_level": 2,
  "manual": true,
  "has_postmortem": true,
  "ai_summary": {"anything": [1, 2, 3]},
  "field_from_the_future": true
}
"""

final class IncidentMappingTests: XCTestCase {
    private func client(_ transport: StubTransport) -> APIClient {
        return APIClient(
            baseURL: URL(string: "https://app.dozor.run")!,
            transport: transport,
            accessToken: { "tok" },
            makeIdempotencyKey: { "generated-key" },
            allowInsecureHTTP: false
        )
    }

    private func data(_ text: String) -> Data { return text.data(using: .utf8)! }

    func testIncidentDecodesContractFieldsAndIgnoresExtras() throws {
        let incident: Incident = try JSONDecoder().decode(Incident.self, from: data(incidentJSON))
        XCTAssertEqual(incident.number, 147)
        XCTAssertEqual(incident.displayNumber, "INC-147")
        XCTAssertEqual(incident.severity, .critical)
        XCTAssertEqual(incident.status, .triggered)
        XCTAssertNil(incident.rootCheckID)
        XCTAssertEqual(incident.rootServiceID, "33333333-3333-4333-8333-333333333333")
        XCTAssertEqual(incident.startedAt, Date(timeIntervalSince1970: 1_796_108_400)) // 2026-12-01T07:00:00Z
        XCTAssertNotNil(incident.lastNotifiedAt, "9 fraction digits are accepted")
        XCTAssertEqual(try XCTUnwrap(incident.escalateAt).timeIntervalSince1970, 1_796_119_500.5, accuracy: 0.001)
        XCTAssertEqual(incident.escalationLevel, 2)
        XCTAssertTrue(incident.manual)
        XCTAssertTrue(incident.hasPostmortem)
    }

    func testIncidentWithoutTheT232FieldsDecodesWithDefaults() throws {
        let edited: String = incidentJSON
            .replacingOccurrences(of: "\"escalation_level\": 2,", with: "")
            .replacingOccurrences(of: "\"manual\": true,", with: "")
            .replacingOccurrences(of: "\"has_postmortem\": true,", with: "")
        let incident: Incident = try JSONDecoder().decode(Incident.self, from: data(edited))
        XCTAssertEqual(incident.escalationLevel, 0)
        XCTAssertFalse(incident.manual)
        XCTAssertFalse(incident.hasPostmortem)
    }

    func testQueuedActionKeepsTheLevelAndOldQueueFilesStillLoad() throws {
        let old: String = "{\"id\":\"k\",\"kind\":\"escalate\",\"incidentID\":\"i\",\"createdAt\":0}"
        let decoded: QueuedAction = try JSONDecoder().decode(QueuedAction.self, from: data(old))
        XCTAssertNil(decoded.expectLevel)
        XCTAssertEqual(decoded.attempts, 0)
        let with: QueuedAction = QueuedAction(id: "k", kind: .escalate, incidentID: "i", noteText: nil, createdAt: Date(timeIntervalSince1970: 0), expectLevel: 2)
        let round: QueuedAction = try JSONDecoder().decode(QueuedAction.self, from: JSONEncoder().encode(with))
        XCTAssertEqual(round.expectLevel, 2)
    }

    func testHTTPEscalateSendsExpectLevelOnlyWhenGiven() async throws {
        let stub: StubTransport = StubTransport()
        stub.body = data(incidentJSON)
        let source: HTTPDozorSource = HTTPDozorSource(client: client(stub))
        _ = try await source.escalateIncident(id: "i1", expectLevel: 4, idempotencyKey: "k-a")
        let sent: [String: Int]? = try stub.requests[0].httpBody.flatMap { try JSONDecoder().decode([String: Int].self, from: $0) }
        XCTAssertEqual(sent, ["expect_level": 4])
        try await source.performQueued(QueuedAction(id: "k-b", kind: .escalate, incidentID: "i1", noteText: nil, createdAt: Date(), expectLevel: 5))
        let queuedBody: [String: Int]? = try stub.requests[1].httpBody.flatMap { try JSONDecoder().decode([String: Int].self, from: $0) }
        XCTAssertEqual(queuedBody, ["expect_level": 5])
    }

    func testEscalateRequestEncodesExpectLevelInSnakeCase() throws {
        let body: Data = try JSONEncoder().encode(EscalateRequest(expectLevel: 3))
        let sent: [String: Int]? = try JSONDecoder().decode([String: Int].self, from: body)
        XCTAssertEqual(sent, ["expect_level": 3])
    }

    func testFakeEscalateWithAStaleLevelReturnsTheCurrentIncidentUnchanged() async throws {
        let source: FakeDozorSource = FakeDozorSource()
        let id: String = FakeDozorSource.criticalIncidentID
        let first: Incident = try await source.escalateIncident(id: id, expectLevel: 0, idempotencyKey: "k1")
        XCTAssertEqual(first.escalationLevel, 1)
        // A retry with a new key and the level it saw before: nothing moves.
        let stale: Incident = try await source.escalateIncident(id: id, expectLevel: 0, idempotencyKey: "k2")
        XCTAssertEqual(stale.escalationLevel, 1)
        let fresh: Incident = try await source.escalateIncident(id: id, expectLevel: 1, idempotencyKey: "k3")
        XCTAssertEqual(fresh.escalationLevel, 2)
        let blind: Incident = try await source.escalateIncident(id: id, idempotencyKey: "k4")
        XCTAssertEqual(blind.escalationLevel, 3, "no expect_level: the endpoint behaves as before")
    }

    func testUnknownSeverityAndStatusFallBackInsteadOfFailing() throws {
        let edited: String = incidentJSON
            .replacingOccurrences(of: "\"severity\": \"critical\"", with: "\"severity\": \"catastrophic\"")
            .replacingOccurrences(of: "\"status\": \"triggered\"", with: "\"status\": \"snoozed\"")
        let incident: Incident = try JSONDecoder().decode(Incident.self, from: data(edited))
        XCTAssertEqual(incident.severity, .warning)
        XCTAssertEqual(incident.status, .triggered, "an unknown status is never shown as resolved")
    }

    func testBadTimestampIsAnInvalidResponse() {
        let edited: String = incidentJSON.replacingOccurrences(of: "2026-12-01T10:00:00+03:00", with: "yesterday")
        XCTAssertThrowsError(try APIClient.decode(Incident.self, from: data(edited))) { (error: Error) in
            XCTAssertEqual(error as? APIError, .invalidResponse)
        }
    }

    func testFractionNormalisation() {
        XCTAssertEqual(DozorDate.normalize("2026-12-01T10:00:00.123456789Z"), "2026-12-01T10:00:00.123Z")
        XCTAssertEqual(DozorDate.normalize("2026-12-01T10:00:00.5+03:00"), "2026-12-01T10:00:00.500+03:00")
        XCTAssertEqual(DozorDate.normalize("2026-12-01T10:00:00Z"), "2026-12-01T10:00:00Z")
        XCTAssertNotNil(DozorDate.parse("2026-12-01T10:00:00Z"))
        XCTAssertNil(DozorDate.parse("2026-12-01"))
    }

    func testDetailDecodesEventsAndAlerts() throws {
        let body: String = incidentJSON.replacingOccurrences(of: "\"field_from_the_future\": true", with: """
        "events": [
          {"id": "e1", "at": "2026-12-01T10:00:00Z", "type": "opened", "actor_id": null, "data": {}},
          {"id": "e2", "at": "2026-12-01T10:01:00Z", "type": "note", "actor_id": "u1", "data": {"text": "restarting"}},
          {"id": "e3", "at": "2026-12-01T10:02:00Z", "type": "brand_new_type", "actor_id": null, "data": null}
        ],
        "events_next_cursor": "abc+/=",
        "alerts": [{"check_id": "c1", "first_at": "2026-12-01T10:00:00Z", "last_at": "2026-12-01T10:03:00Z", "count": 4}]
        """)
        let detail: IncidentDetail = try JSONDecoder().decode(IncidentDetail.self, from: data(body))
        XCTAssertEqual(detail.incident.number, 147)
        XCTAssertEqual(detail.events.count, 3)
        XCTAssertEqual(detail.events[1].noteText, "restarting")
        XCTAssertEqual(IncidentText.eventTitle(detail.events[2]), L10n.string("incident.event.other"))
        XCTAssertEqual(detail.eventsNextCursor, "abc+/=")
        XCTAssertEqual(detail.alerts.first?.count, 4)
    }

    func testListRequestAndPageMapping() async throws {
        let stub: StubTransport = StubTransport()
        stub.body = data("{\"items\": [" + incidentJSON + "], \"next_cursor\": \"c+1=\"}")
        let source: HTTPDozorSource = HTTPDozorSource(client: client(stub))
        let page: IncidentPage = try await source.listIncidents(status: .triggered, cursor: "a+b&c=d", limit: 25)
        XCTAssertEqual(page.items.count, 1)
        XCTAssertEqual(page.nextCursor, "c+1=")
        let request: URLRequest = try XCTUnwrap(stub.requests.first)
        XCTAssertEqual(request.httpMethod, "GET")
        XCTAssertEqual(request.url?.absoluteString, "https://app.dozor.run/api/v1/incidents?limit=25&status=triggered&cursor=a%2Bb%26c%3Dd")
        XCTAssertNil(request.value(forHTTPHeaderField: "Idempotency-Key"), "GET carries no key")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer tok")
    }

    func testAckIsAPostWithSourceAndTheGivenKey() async throws {
        let stub: StubTransport = StubTransport()
        stub.body = data(incidentJSON)
        let source: HTTPDozorSource = HTTPDozorSource(client: client(stub))
        let incident: Incident = try await source.ackIncident(id: "11111111-1111-4111-8111-111111111111", source: .ios, idempotencyKey: "queued-key-7")
        XCTAssertEqual(incident.number, 147)
        let request: URLRequest = try XCTUnwrap(stub.requests.first)
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(request.url?.path, "/api/v1/incidents/11111111-1111-4111-8111-111111111111/ack")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Idempotency-Key"), "queued-key-7")
        let sent: [String: String]? = try request.httpBody.flatMap { try JSONDecoder().decode([String: String].self, from: $0) }
        XCTAssertEqual(sent, ["source": "ios"])
    }

    func testEscalateAndResolveHaveNoBodyButCarryTheKey() async throws {
        let stub: StubTransport = StubTransport()
        stub.body = data(incidentJSON)
        let source: HTTPDozorSource = HTTPDozorSource(client: client(stub))
        _ = try await source.escalateIncident(id: "i1", idempotencyKey: "k-esc")
        _ = try await source.resolveIncident(id: "i1", idempotencyKey: "k-res")
        let requests: [URLRequest] = stub.requests
        XCTAssertEqual(requests.map { $0.url?.path ?? "" }, ["/api/v1/incidents/i1/escalate", "/api/v1/incidents/i1/resolve"])
        XCTAssertEqual(requests.map { $0.value(forHTTPHeaderField: "Idempotency-Key") ?? "" }, ["k-esc", "k-res"])
        XCTAssertTrue(requests.allSatisfy { $0.httpBody == nil })
    }

    func testSnoozeAndNoteBodies() async throws {
        let stub: StubTransport = StubTransport()
        stub.body = data(incidentJSON)
        let source: HTTPDozorSource = HTTPDozorSource(client: client(stub))
        _ = try await source.snoozeIncident(id: "i1", minutes: 10, idempotencyKey: "k-s")
        let snooze: URLRequest = try XCTUnwrap(stub.requests.first)
        XCTAssertEqual(snooze.url?.path, "/api/v1/incidents/i1/snooze")
        let minutes: [String: Int]? = try snooze.httpBody.flatMap { try JSONDecoder().decode([String: Int].self, from: $0) }
        XCTAssertEqual(minutes, ["minutes": 10])

        stub.body = data("{\"id\": \"e9\", \"at\": \"2026-12-01T10:01:00Z\", \"type\": \"note\", \"actor_id\": \"u1\", \"data\": {\"text\": \"hi\"}}")
        let event: IncidentEvent = try await source.noteIncident(id: "i1", text: "hi", idempotencyKey: "k-n")
        XCTAssertEqual(event.noteText, "hi")
        let note: URLRequest = try XCTUnwrap(stub.requests.last)
        XCTAssertEqual(note.url?.path, "/api/v1/incidents/i1/notes")
        let text: [String: String]? = try note.httpBody.flatMap { try JSONDecoder().decode([String: String].self, from: $0) }
        XCTAssertEqual(text, ["text": "hi"])
    }

    func testQueuedActionCountsAsSentEvenWhenTheBodyIsGarbage() async throws {
        let stub: StubTransport = StubTransport()
        stub.body = data("<html>not json</html>")
        let source: HTTPDozorSource = HTTPDozorSource(client: client(stub))
        let ack: QueuedAction = QueuedAction(id: "queued-1", kind: .ack, incidentID: "i1", noteText: nil, createdAt: Date())
        let note: QueuedAction = QueuedAction(id: "queued-2", kind: .note, incidentID: "i1", noteText: "hi", createdAt: Date())
        try await source.performQueued(ack)
        try await source.performQueued(note)
        let requests: [URLRequest] = stub.requests
        XCTAssertEqual(requests.map { $0.url?.path ?? "" }, ["/api/v1/incidents/i1/ack", "/api/v1/incidents/i1/notes"])
        XCTAssertEqual(requests.map { $0.value(forHTTPHeaderField: "Idempotency-Key") ?? "" }, ["queued-1", "queued-2"])
    }

    func testQueuedActionStillFailsOnANon2xxAnswer() async {
        let stub: StubTransport = StubTransport()
        stub.status = 503
        let source: HTTPDozorSource = HTTPDozorSource(client: client(stub))
        do {
            try await source.performQueued(QueuedAction(id: "q", kind: .resolve, incidentID: "i1", noteText: nil, createdAt: Date()))
            XCTFail("expected an error")
        } catch {
            XCTAssertEqual((error as? APIError)?.isRetryable, true)
        }
    }

    func testServerRefusalMapsToAnApiError() async {
        let stub: StubTransport = StubTransport()
        stub.status = 409
        stub.body = data("{\"error\": {\"code\": \"conflict\", \"message\": \"resolved\"}}")
        let source: HTTPDozorSource = HTTPDozorSource(client: client(stub))
        do {
            _ = try await source.ackIncident(id: "i1", source: .ios, idempotencyKey: "k")
            XCTFail("expected an error")
        } catch {
            XCTAssertEqual((error as? APIError)?.code, "conflict")
            XCTAssertEqual((error as? APIError)?.messageKey, "error.conflict")
            XCTAssertTrue((error as? APIError)?.isDefiniteClientError ?? false)
        }
    }
}

final class FakeIncidentSourceTests: XCTestCase {
    func testDemoDataHasACriticalOpenIncidentAndResolvedOnes() async throws {
        let fake: FakeDozorSource = FakeDozorSource()
        let page: IncidentPage = try await fake.listIncidents(status: nil, cursor: nil, limit: 50)
        XCTAssertEqual(page.items.count, 4)
        XCTAssertEqual(page.items.first?.severity, .critical)
        XCTAssertNotNil(page.items.first?.escalateAt)
        let open: IncidentPage = try await fake.listIncidents(status: .triggered, cursor: nil, limit: 50)
        XCTAssertEqual(open.items.count, 2)
    }

    func testPagingWithACursor() async throws {
        let fake: FakeDozorSource = FakeDozorSource()
        let first: IncidentPage = try await fake.listIncidents(status: nil, cursor: nil, limit: 3)
        XCTAssertEqual(first.items.count, 3)
        let cursor: String = try XCTUnwrap(first.nextCursor)
        let second: IncidentPage = try await fake.listIncidents(status: nil, cursor: cursor, limit: 3)
        XCTAssertEqual(second.items.count, 1)
        XCTAssertNil(second.nextCursor)
    }

    func testAckTwiceWithTheSameKeyAppliesOnce() async throws {
        let fake: FakeDozorSource = FakeDozorSource()
        let id: String = FakeDozorSource.criticalIncidentID
        let first: Incident = try await fake.ackIncident(id: id, source: .ios, idempotencyKey: "same")
        let second: Incident = try await fake.ackIncident(id: id, source: .ios, idempotencyKey: "same")
        XCTAssertEqual(first, second)
        XCTAssertEqual(first.status, .acknowledged)
        let detail: IncidentDetail = try await fake.incident(id: id)
        XCTAssertEqual(detail.events.filter { $0.type == "acked" }.count, 1)
    }

    func testAcknowledgedIncidentCanStillBeEscalatedButResolvedCannot() async throws {
        let fake: FakeDozorSource = FakeDozorSource()
        let id: String = FakeDozorSource.criticalIncidentID
        _ = try await fake.ackIncident(id: id, source: .ios, idempotencyKey: "a")
        let escalated: Incident = try await fake.escalateIncident(id: id, idempotencyKey: "e")
        XCTAssertTrue(escalated.escalated)
        XCTAssertEqual(escalated.status, .acknowledged)
        do {
            _ = try await fake.escalateIncident(id: FakeDozorSource.resolvedIncidentID, idempotencyKey: "e2")
            XCTFail("a resolved incident cannot be escalated")
        } catch {
            XCTAssertEqual((error as? APIError)?.code, "conflict")
        }
    }

    func testSnoozeDoesNotChangeTheIncidentAndValidatesMinutes() async throws {
        let fake: FakeDozorSource = FakeDozorSource()
        let id: String = FakeDozorSource.criticalIncidentID
        let before: IncidentDetail = try await fake.incident(id: id)
        let after: Incident = try await fake.snoozeIncident(id: id, minutes: 10, idempotencyKey: "s")
        XCTAssertEqual(after, before.incident, "Q-40: snooze mutes non-critical notifications only, the critical incident is untouched")
        do {
            _ = try await fake.snoozeIncident(id: id, minutes: 0, idempotencyKey: "s2")
            XCTFail("minutes must be 1...1440")
        } catch {
            XCTAssertEqual((error as? APIError)?.code, "validation_failed")
        }
    }

    func testNoteAndResolve() async throws {
        let fake: FakeDozorSource = FakeDozorSource()
        let id: String = FakeDozorSource.warningIncidentID
        let note: IncidentEvent = try await fake.noteIncident(id: id, text: "  renewing cert ", idempotencyKey: "n")
        XCTAssertEqual(note.noteText, "renewing cert")
        let resolved: Incident = try await fake.resolveIncident(id: id, idempotencyKey: "r")
        XCTAssertEqual(resolved.status, .resolved)
        XCTAssertNotNil(resolved.resolvedAt)
    }
}
