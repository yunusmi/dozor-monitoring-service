import XCTest
@testable import Dozor

/// The `dozor` block of an incident push (contracts/push PushData) as APNs delivers it to `userInfo`.
final class PushPayloadTests: XCTestCase {
    static let incidentID: String = "0190c4f2-7a1b-7c3d-8e4f-5a6b7c8d9e0f"
    static let token: String = "dz_ack_" + String(repeating: "A1b2C3", count: 8) + "x"

    /// The payload the worker builds (apps/worker push/payload.ts apnsMessage), decoded like iOS does.
    static func userInfo(_ json: String) throws -> [AnyHashable: Any] {
        let object: Any = try JSONSerialization.jsonObject(with: Data(json.utf8))
        return try XCTUnwrap(object as? [AnyHashable: Any])
    }

    static let criticalJSON: String = """
    {
      "aps": {
        "alert": {"title": "gateway: push API не отвечает", "body": "503 из 3 регионов"},
        "category": "INCIDENT",
        "interruption-level": "critical",
        "sound": {"critical": 1, "name": "default", "volume": 1},
        "thread-id": "\(incidentID)"
      },
      "dozor": {
        "incident_id": "\(incidentID)",
        "number": "147",
        "severity": "critical",
        "title": "gateway: push API не отвечает",
        "env_id": "0190c4f2-0000-7000-8000-000000000001",
        "escalate_at": "2026-12-04T03:16:24.123Z",
        "action_token": "\(token)"
      }
    }
    """

    func testCriticalPushIsReadCompletely() throws {
        let push: IncidentPush = try XCTUnwrap(PushPayloadParser.parse(try PushPayloadTests.userInfo(PushPayloadTests.criticalJSON)))
        XCTAssertEqual(push.incidentID, PushPayloadTests.incidentID)
        XCTAssertEqual(push.number, 147)
        XCTAssertEqual(push.displayNumber, "INC-147")
        XCTAssertEqual(push.severity, .critical)
        XCTAssertEqual(push.title, "gateway: push API не отвечает")
        XCTAssertEqual(push.envID, "0190c4f2-0000-7000-8000-000000000001")
        XCTAssertEqual(push.escalateAt, DozorDate.parse("2026-12-04T03:16:24.123Z"))
        XCTAssertNotNil(push.escalateAt)
        XCTAssertEqual(push.actionToken, PushPayloadTests.token)
        XCTAssertTrue(push.isActionable)
        XCTAssertEqual(push.interruption, .critical)
        XCTAssertEqual(push.category, PushCategories.incident)
        XCTAssertNil(push.escalationLevel, "not in the PushData contract yet")
    }

    func testRecoveryWithoutTokenIsReadButNotActionable() throws {
        let json: String = """
        {"aps": {"alert": {"title": "t", "body": "b"}, "interruption-level": "active", "sound": "default"},
         "dozor": {"incident_id": "\(PushPayloadTests.incidentID)", "number": "9", "severity": "warning", "title": "x", "env_id": "\(PushPayloadTests.incidentID)"}}
        """
        let push: IncidentPush = try XCTUnwrap(PushPayloadParser.parse(try PushPayloadTests.userInfo(json)))
        XCTAssertNil(push.actionToken)
        XCTAssertFalse(push.isActionable)
        XCTAssertNil(push.escalateAt)
        XCTAssertNil(push.category)
        XCTAssertEqual(push.interruption, .active)
    }

    func testPushWithoutDozorBlockIsIgnored() throws {
        let info: [AnyHashable: Any] = try PushPayloadTests.userInfo(#"{"aps": {"alert": {"title": "t", "body": "b"}}}"#)
        XCTAssertNil(PushPayloadParser.parse(info))
        XCTAssertNil(PushPayloadParser.parse([:]))
        XCTAssertNil(PushPayloadParser.parse(["dozor": "not a dictionary"]))
    }

    func testIncidentIDMustBeAUUIDAndIsLowerCased() {
        var block: [String: Any] = ["incident_id": "../../me", "number": "1"]
        XCTAssertNil(PushPayloadParser.parse(["dozor": block]))
        block["incident_id"] = PushPayloadTests.incidentID.uppercased()
        XCTAssertEqual(PushPayloadParser.parse(["dozor": block])?.incidentID, PushPayloadTests.incidentID)
    }

    func testNumberRules() {
        func number(_ value: Any) -> Int? {
            return PushPayloadParser.parse(["dozor": ["incident_id": PushPayloadTests.incidentID, "number": value] as [String: Any]])?.number
        }
        XCTAssertEqual(number("147"), 147)
        XCTAssertEqual(number(147), 147, "a typed number from a future server is accepted")
        XCTAssertEqual(number("1"), 1)
        XCTAssertEqual(number(1), 1)
        XCTAssertNil(number("0"))
        XCTAssertNil(number("012"))
        XCTAssertNil(number("-3"))
        XCTAssertNil(number("12a"))
        XCTAssertNil(number("12345678901"), "more than 10 digits")
        XCTAssertNil(number(true))
        XCTAssertNil(number(1.5))
    }

    func testUnknownSeverityReadsAsWarningAndUnknownKeysAreIgnored() {
        let info: [AnyHashable: Any] = ["dozor": ["incident_id": PushPayloadTests.incidentID, "number": "5", "severity": "catastrophic", "brand_new": "x"] as [String: Any]]
        let push: IncidentPush? = PushPayloadParser.parse(info)
        XCTAssertEqual(push?.severity, .warning)
        XCTAssertEqual(push?.title, "")
    }

    func testTokenIsKeptOnlyWhenItIsSafeForAHeader() {
        XCTAssertEqual(PushPayloadParser.actionToken(PushPayloadTests.token), PushPayloadTests.token)
        XCTAssertNil(PushPayloadParser.actionToken("dz_ack_"), "prefix only")
        XCTAssertNil(PushPayloadParser.actionToken("dz_api_abc"), "another kind of token")
        XCTAssertNil(PushPayloadParser.actionToken("dz_ack_abc\r\nX-Evil: 1"), "header injection")
        XCTAssertNil(PushPayloadParser.actionToken("dz_ack_abc def"))
        XCTAssertNil(PushPayloadParser.actionToken("dz_ack_абв"), "non-ASCII")
        XCTAssertNil(PushPayloadParser.actionToken("dz_ack_" + String(repeating: "a", count: 250)), "over 256 characters")
        XCTAssertNotNil(PushPayloadParser.actionToken("dz_ack_" + String(repeating: "a", count: 249)))
    }

    func testBadTokenDropsOnlyTheToken() {
        let info: [AnyHashable: Any] = ["dozor": ["incident_id": PushPayloadTests.incidentID, "number": "5", "action_token": "Bearer x"] as [String: Any]]
        let push: IncidentPush? = PushPayloadParser.parse(info)
        XCTAssertNotNil(push)
        XCTAssertNil(push?.actionToken)
    }

    func testEscalationLevelIsReadWhenAServerSendsIt() {
        func level(_ value: Any) -> Int? {
            return PushPayloadParser.parse(["dozor": ["incident_id": PushPayloadTests.incidentID, "number": "5", "escalation_level": value] as [String: Any]])?.escalationLevel
        }
        XCTAssertEqual(level("2"), 2)
        XCTAssertEqual(level(0), 0)
        XCTAssertEqual(level(3), 3)
        XCTAssertNil(level("-1"))
        XCTAssertNil(level("two"))
        XCTAssertNil(level(false))
    }

    func testBadTimestampAndBadEnvAreDroppedNotFatal() {
        let info: [AnyHashable: Any] = ["dozor": ["incident_id": PushPayloadTests.incidentID, "number": "5", "escalate_at": "soon", "env_id": "prod"] as [String: Any]]
        let push: IncidentPush? = PushPayloadParser.parse(info)
        XCTAssertNotNil(push)
        XCTAssertNil(push?.escalateAt)
        XCTAssertNil(push?.envID)
    }

    func testOverlongTitleIsCut() {
        let info: [AnyHashable: Any] = ["dozor": ["incident_id": PushPayloadTests.incidentID, "number": "5", "title": String(repeating: "x", count: 500)] as [String: Any]]
        XCTAssertEqual(PushPayloadParser.parse(info)?.title.count, PushPayloadParser.maxTitleLength)
    }

    func testTestAlertIsRecognised() {
        XCTAssertTrue(PushTestAlert.isTest([PushTestAlert.userInfoKey: true]))
        XCTAssertFalse(PushTestAlert.isTest([:]))
        XCTAssertFalse(PushTestAlert.isTest([PushTestAlert.userInfoKey: "yes"]))
    }
}
