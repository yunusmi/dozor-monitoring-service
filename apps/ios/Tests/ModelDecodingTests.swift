import XCTest
@testable import Dozor

final class ModelDecodingTests: XCTestCase {
    private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
        return try APIClient.decode(type, from: Data(json.utf8))
    }

    func testServiceToleratesNewFieldsAndAnUnknownType() throws {
        let service: Service = try decode(Service.self, """
        {"id":"s1","name":"gateway","type":"quantum","owner_team":null,"managed_by":null,"future":{"x":1},
         "envs":[{"env_id":"e1","base_url":"gw.example.com","enabled":true,"extra":1}],"deps":[],"created_at":"2026-12-01T00:00:00Z"}
        """)
        XCTAssertEqual(service.name, "gateway")
        XCTAssertEqual(service.type, "quantum")
        XCTAssertNil(service.ownerTeam)
        XCTAssertEqual(service.envs.first?.baseURL, "gw.example.com")
    }

    func testUnknownServiceStateReadsAsNoData() throws {
        let node: ServiceGraphNode = try decode(ServiceGraphNode.self, #"{"id":"s1","name":"x","type":"http","state":"on_fire"}"#)
        XCTAssertEqual(node.state, .noData)
        let none: ServiceGraphNode = try decode(ServiceGraphNode.self, #"{"id":"s2","name":"x","type":"http"}"#)
        XCTAssertNil(none.state)
    }

    func testCheckSummaryReadsATargetFromTheConfig() throws {
        let http: CheckSummary = try decode(CheckSummary.self, #"{"id":"c1","kind":"http","severity":"critical","interval_s":30,"config":{"method":"GET","url":"/push-api/health"}}"#)
        XCTAssertEqual(http.target, "GET /push-api/health")
        XCTAssertEqual(http.severity, .critical)
        let tcp: CheckSummary = try decode(CheckSummary.self, #"{"id":"c2","kind":"tcp","severity":"warning","interval_s":60,"config":{"host":"db.local","port":5432}}"#)
        XCTAssertEqual(tcp.target, "db.local")
        let bare: CheckSummary = try decode(CheckSummary.self, #"{"id":"c3","kind":"heartbeat","severity":"warning"}"#)
        XCTAssertNil(bare.target)
        XCTAssertEqual(bare.intervalSeconds, 0)
    }

    func testScheduleAndTimelineDecode() throws {
        let schedule: Schedule = try decode(Schedule.self, """
        {"id":"sc","name":"Backend","team":null,"timezone":"Europe/Moscow","anchor_date":"2026-01-02","handoff_dow":5,"handoff_time":"10:00",
         "layers":[{"id":"l1","kind":"primary","rotation_days":7,"members":["a","b"],"offset_days":0,"restrictions":null},
                   {"id":"l2","kind":"hologram","rotation_days":7,"members":["c"],"offset_days":0,"restrictions":null}]}
        """)
        XCTAssertEqual(schedule.handoffDow, 5)
        XCTAssertEqual(schedule.zone.identifier, "Europe/Moscow")
        XCTAssertEqual(schedule.layers[1].kind, .secondary)
        let timeline: Timeline = try decode(Timeline.self, """
        {"layers":[{"layer_id":"l1","kind":"primary","segments":[
          {"user_id":"a","starts_at":"2026-12-01T07:00:00.000Z","ends_at":"2026-12-08T07:00:00Z","source":"layer"},
          {"user_id":null,"nobody":"all_on_vacation","starts_at":"2026-12-08T07:00:00Z","ends_at":"2026-12-09T07:00:00Z","source":"override"}]}]}
        """)
        XCTAssertEqual(timeline.layers[0].segments.count, 2)
        XCTAssertNil(timeline.layers[0].segments[1].userID)
        XCTAssertEqual(timeline.layers[0].segments[1].source, .overridden)
        XCTAssertEqual(timeline.layers[0].segments[1].nobody, "all_on_vacation")
    }

    func testScheduleWithUnknownZoneFallsBackToUTC() throws {
        let schedule: Schedule = try decode(Schedule.self, #"{"id":"sc","name":"x","timezone":"Mars/Olympus","layers":[]}"#)
        XCTAssertEqual(schedule.zone.secondsFromGMT(), 0)
    }

    func testMemberAndSwapRequestDecode() throws {
        let member: OrgMember = try decode(OrgMember.self, #"{"user_id":"u1","email":"a@b.c","name":null,"role":"engineer","env_scope":"all","teams":[]}"#)
        XCTAssertEqual(member.displayName, "a@b.c")
        let swap: SwapRequest = try decode(SwapRequest.self, #"{"id":"w1","schedule_id":"sc","from_user_id":"u1","to_user_id":"u2","starts_at":"2026-12-05T10:00:00Z","ends_at":"2026-12-06T10:00:00Z","status":"pending"}"#)
        XCTAssertEqual(swap.toUserID, "u2")
    }

    func testMeDecodes() throws {
        let me: Me = try decode(Me.self, #"{"id":"u1","email":"a@b.c","name":"Анна","locale":"ru","timezone":"Europe/Moscow","mfa_enabled":true,"created_at":"2026-01-01T00:00:00Z"}"#)
        XCTAssertEqual(me.name, "Анна")
        XCTAssertTrue(me.mfaEnabled)
        XCTAssertEqual(me.sessionUser.timezone, "Europe/Moscow")
    }

    func testUpdateMeOmitsUnchangedFields() throws {
        let data: Data = try JSONEncoder().encode(UpdateMeRequest(name: nil, timezone: "Asia/Tokyo", locale: nil))
        let object: [String: String] = try XCTUnwrap(try JSONSerialization.jsonObject(with: data) as? [String: String])
        XCTAssertEqual(object, ["timezone": "Asia/Tokyo"])
    }

    func testRulesRoundTripAndSendAnExplicitNullForNoQuietHours() throws {
        let rules: UserRules = try decode(UserRules.self, #"{"rules":[{"severity":"warning","steps":[{"channel":"telegram","delay_s":60}],"quiet_hours":{"from":"00:00","to":"08:00"},"only_on_shift":true}]}"#)
        XCTAssertEqual(rules.rules[0].quietHours?.to, "08:00")
        XCTAssertEqual(rules.rules[0].steps[0].delaySeconds, 60)
        let plain: UserRule = NotificationToggles.defaultRule(severity: "critical")
        let text: String = String(decoding: try JSONEncoder().encode(plain), as: UTF8.self)
        XCTAssertTrue(text.contains("\"quiet_hours\":null"), text)
        XCTAssertTrue(text.contains("\"delay_s\":0"), text)
        let again: UserRule = try JSONDecoder().decode(UserRule.self, from: try JSONEncoder().encode(plain))
        XCTAssertEqual(again, plain)
    }

    func testMaintenanceRequestUsesContractKeys() throws {
        let body: MaintenanceRequest = MaintenanceRequest(title: "t", startsAt: "2026-12-03T10:00:00Z", endsAt: "2026-12-03T11:00:00Z", serviceIDs: ["s1"], message: "", suppressAlerts: true)
        let object: [String: Any] = try XCTUnwrap(try JSONSerialization.jsonObject(with: JSONEncoder().encode(body)) as? [String: Any])
        XCTAssertEqual(Set(object.keys), ["title", "starts_at", "ends_at", "service_ids", "message", "suppress_alerts"])
        XCTAssertEqual(object["suppress_alerts"] as? Bool, true)
    }

    func testTimestampFormatIsUTCWithZ() {
        XCTAssertEqual(DozorDate.format(Date(timeIntervalSince1970: 0)), "1970-01-01T00:00:00Z")
    }

    func testRequestPathsEncodeValues() {
        XCTAssertEqual(HTTPDozorSource.servicesPath(env: "e 1", cursor: "a+b", limit: 200), "/api/v1/services?limit=200&env=e%201&cursor=a%2Bb")
        XCTAssertEqual(HTTPDozorSource.graphPath(env: nil), "/api/v1/services/graph")
        XCTAssertEqual(HTTPDozorSource.checksPath(serviceID: "x/y", env: nil), "/api/v1/services/x%2Fy/checks")
        let path: String = HTTPDozorSource.timelinePath(scheduleID: "s1", from: Date(timeIntervalSince1970: 0), to: Date(timeIntervalSince1970: 3600))
        XCTAssertEqual(path, "/api/v1/schedules/s1/timeline?from=1970-01-01T00:00:00Z&to=1970-01-01T01:00:00Z")
    }
}
