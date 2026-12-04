import XCTest
@testable import Dozor

final class DeepLinkTests: XCTestCase {
    private func parse(_ raw: String) -> DeepLink? {
        guard let url: URL = URL(string: raw) else { return nil }
        return DeepLinkParser.parse(url: url)
    }

    func testWidgetTabLinks() {
        XCTAssertEqual(parse("dozor://incidents"), .tab(.incidents))
        XCTAssertEqual(parse("dozor://services"), .tab(.services))
        XCTAssertEqual(parse("dozor://oncall"), .tab(.onCall))
        XCTAssertEqual(parse("DOZOR://Incidents/"), .tab(.incidents))
    }

    func testIncidentIDLink() {
        XCTAssertEqual(parse("dozor://incidents/inc_42-A"), .incident(id: "inc_42-A"))
    }

    func testUnknownAndMalformedAreIgnored() {
        XCTAssertNil(parse("https://incidents"))
        XCTAssertNil(parse("dozor://"))
        XCTAssertNil(parse("dozor:incidents"))
        XCTAssertNil(parse("dozor://settings"))
        XCTAssertNil(parse("dozor://services/extra"))
        XCTAssertNil(parse("dozor://incidents/a/b"))
        XCTAssertNil(parse("dozor://incidents/a%20b"))
        XCTAssertNil(parse("dozor://incidents/..%2Fx"))
        XCTAssertNil(parse("dozor://incidents/" + String(repeating: "a", count: 129)))
    }

    func testActivityPayload() {
        let type: String = "dev.dozor.incident"
        XCTAssertEqual(DeepLinkParser.parse(activityType: type, userInfo: ["incident_id": "abc-1"]), .incident(id: "abc-1"))
        XCTAssertNil(DeepLinkParser.parse(activityType: type, userInfo: nil))
        XCTAssertNil(DeepLinkParser.parse(activityType: type, userInfo: ["incident_id": 5]))
        XCTAssertNil(DeepLinkParser.parse(activityType: type, userInfo: ["incident_id": ""]))
        XCTAssertNil(DeepLinkParser.parse(activityType: type, userInfo: ["other": "x"]))
        XCTAssertNil(DeepLinkParser.parse(activityType: "other.type", userInfo: ["incident_id": "abc"]))
    }

    @MainActor
    func testRouterKeepsTargetUntilConsumed() {
        let router: DeepLinkRouter = DeepLinkRouter()
        router.handle(url: URL(string: "dozor://services")!)
        router.handle(url: URL(string: "dozor://bogus")!)
        XCTAssertEqual(router.consume(), .tab(.services))
        XCTAssertNil(router.consume())
    }

    @MainActor
    func testExpiredTargetIsDropped() {
        var clock: Date = Date(timeIntervalSince1970: 1_000)
        let router: DeepLinkRouter = DeepLinkRouter(now: { clock })
        router.handle(url: URL(string: "dozor://oncall")!)
        clock = clock.addingTimeInterval(DeepLinkRouter.maxAge + 1)
        XCTAssertNil(router.consume())
        router.handle(url: URL(string: "dozor://oncall")!)
        clock = clock.addingTimeInterval(60)
        XCTAssertEqual(router.consume(), .tab(.onCall))
    }

    @MainActor
    func testClearAndAccountSwitchRule() {
        let router: DeepLinkRouter = DeepLinkRouter()
        router.handle(url: URL(string: "dozor://incidents/abc")!)
        router.clear()
        XCTAssertNil(router.consume())
        XCTAssertTrue(DeepLinkRouter.shouldClear(oldUserID: "u1", newUserID: nil))
        XCTAssertTrue(DeepLinkRouter.shouldClear(oldUserID: "u1", newUserID: "u2"))
        XCTAssertFalse(DeepLinkRouter.shouldClear(oldUserID: "u1", newUserID: "u1"))
        XCTAssertFalse(DeepLinkRouter.shouldClear(oldUserID: nil, newUserID: "u1"))
    }
}
