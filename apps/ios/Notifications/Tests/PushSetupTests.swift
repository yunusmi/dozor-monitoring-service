import UserNotifications
import XCTest
@testable import Dozor

/// Device registration rules, M7 permission rules, M8 test alert rules, onboarding gate and the strings table.
final class PushSetupTests: XCTestCase {
    // MARK: device registration

    func testDeviceTokenIsLowerCaseHex() {
        XCTAssertEqual(DeviceRegistrationLogic.hexToken(Data([0x00, 0x0f, 0xa0, 0xff])), "000fa0ff")
        XCTAssertEqual(DeviceRegistrationLogic.hexToken(Data()), "")
    }

    func testRegisterBodyMatchesTheContract() throws {
        let data: Data = try JSONEncoder().encode(RegisterDeviceBody(platform: "ios", pushToken: "abcd", criticalAllowed: true))
        let object: [String: AnyHashable]? = try JSONSerialization.jsonObject(with: data) as? [String: AnyHashable]
        XCTAssertEqual(object, ["platform": "ios", "push_token": "abcd", "critical_allowed": true])
    }

    func testFingerprintChangesWithAccountTokenAndCriticalFlag() {
        let base: String = DeviceRegistrationLogic.fingerprint(owner: "cloud:ru|u1", pushToken: "t1", criticalAllowed: false)
        XCTAssertEqual(base, DeviceRegistrationLogic.fingerprint(owner: "cloud:ru|u1", pushToken: "t1", criticalAllowed: false))
        XCTAssertNotEqual(base, DeviceRegistrationLogic.fingerprint(owner: "cloud:ru|u2", pushToken: "t1", criticalAllowed: false))
        XCTAssertNotEqual(base, DeviceRegistrationLogic.fingerprint(owner: "cloud:ru|u1", pushToken: "t2", criticalAllowed: false))
        XCTAssertNotEqual(base, DeviceRegistrationLogic.fingerprint(owner: "cloud:ru|u1", pushToken: "t1", criticalAllowed: true))
        XCTAssertFalse(base.contains("t1"), "the token itself is not stored")
    }

    func testRegistrationIsRepeatedOnChangeOrAfterAWeek() {
        let now: Date = Date(timeIntervalSince1970: 1_800_000_000)
        let record: DeviceRegistrationRecord = DeviceRegistrationRecord(fingerprint: "f", at: now.addingTimeInterval(-3600))
        XCTAssertTrue(DeviceRegistrationLogic.needsRegistration(fingerprint: "f", last: nil, now: now))
        XCTAssertFalse(DeviceRegistrationLogic.needsRegistration(fingerprint: "f", last: record, now: now))
        XCTAssertTrue(DeviceRegistrationLogic.needsRegistration(fingerprint: "g", last: record, now: now))
        let old: DeviceRegistrationRecord = DeviceRegistrationRecord(fingerprint: "f", at: now.addingTimeInterval(-DeviceRegistrationLogic.refreshInterval))
        XCTAssertTrue(DeviceRegistrationLogic.needsRegistration(fingerprint: "f", last: old, now: now))
        let future: DeviceRegistrationRecord = DeviceRegistrationRecord(fingerprint: "f", at: now.addingTimeInterval(3600))
        XCTAssertTrue(DeviceRegistrationLogic.needsRegistration(fingerprint: "f", last: future, now: now), "a clock moved back")
    }

    func testTargetOfAnOwner() {
        XCTAssertEqual(DeviceRegistrationLogic.targetStorage(owner: "cloud:ru|u1"), "cloud:ru")
        XCTAssertEqual(DeviceRegistrationLogic.targetStorage(owner: "custom:https://mon.example.com:8443|0190c4f2-7a1b"), "custom:https://mon.example.com:8443")
        XCTAssertNil(DeviceRegistrationLogic.targetStorage(owner: "nobar"))
        XCTAssertNil(DeviceRegistrationLogic.targetStorage(owner: "|u1"))
    }

    // MARK: M7 permissions

    private func snapshot(_ authorization: PushPermissionSnapshot.Authorization, critical: PushPermissionSnapshot.Setting) -> PushPermissionSnapshot {
        return PushPermissionSnapshot(authorization: authorization, critical: critical, timeSensitive: .enabled)
    }

    func testFirstRunAsksForEverything() {
        let s: PushPermissionSnapshot = snapshot(.notDetermined, critical: .disabled)
        XCTAssertEqual(PushPermissionLogic.notificationsRow(s), .notAsked)
        XCTAssertEqual(PushPermissionLogic.criticalRow(s, criticalAsked: false), .notAsked)
        XCTAssertEqual(PushPermissionLogic.primaryAction(s, criticalAsked: false), .request)
        XCTAssertFalse(PushPermissionLogic.criticalAllowed(s))
    }

    func testEverythingAllowedProceeds() {
        let s: PushPermissionSnapshot = snapshot(.authorized, critical: .enabled)
        XCTAssertEqual(PushPermissionLogic.notificationsRow(s), .granted)
        XCTAssertEqual(PushPermissionLogic.criticalRow(s, criticalAsked: true), .granted)
        XCTAssertEqual(PushPermissionLogic.primaryAction(s, criticalAsked: true), .proceed)
        XCTAssertTrue(PushPermissionLogic.criticalAllowed(s))
    }

    func testCriticalRefusedAfterAskingOpensSettings() {
        let s: PushPermissionSnapshot = snapshot(.authorized, critical: .disabled)
        XCTAssertEqual(PushPermissionLogic.criticalRow(s, criticalAsked: false), .notAsked, "iOS cannot tell never-asked from refused")
        XCTAssertEqual(PushPermissionLogic.primaryAction(s, criticalAsked: false), .request)
        XCTAssertEqual(PushPermissionLogic.criticalRow(s, criticalAsked: true), .denied)
        XCTAssertEqual(PushPermissionLogic.primaryAction(s, criticalAsked: true), .openSettings)
        XCTAssertFalse(PushPermissionLogic.criticalAllowed(s))
    }

    func testBuildWithoutTheEntitlementStillGoesOn() {
        let s: PushPermissionSnapshot = snapshot(.authorized, critical: .notSupported)
        XCTAssertEqual(PushPermissionLogic.criticalRow(s, criticalAsked: true), .unavailable)
        XCTAssertEqual(PushPermissionLogic.primaryAction(s, criticalAsked: true), .proceed)
        XCTAssertFalse(PushPermissionLogic.criticalAllowed(s))
    }

    func testNotificationsDeniedOpensSettings() {
        let s: PushPermissionSnapshot = snapshot(.denied, critical: .disabled)
        XCTAssertEqual(PushPermissionLogic.notificationsRow(s), .denied)
        XCTAssertEqual(PushPermissionLogic.criticalRow(s, criticalAsked: true), .denied)
        XCTAssertEqual(PushPermissionLogic.primaryAction(s, criticalAsked: true), .openSettings)
        XCTAssertFalse(s.canNotify)
    }

    func testProvisionalAsksForTheFullPermission() {
        let s: PushPermissionSnapshot = snapshot(.provisional, critical: .enabled)
        XCTAssertTrue(s.canNotify)
        XCTAssertEqual(PushPermissionLogic.primaryAction(s, criticalAsked: true), .request)
    }

    func testOnboardingShowsOnceAndNotWhenAllIsAllowed() {
        let fresh: PushPermissionSnapshot = snapshot(.notDetermined, critical: .disabled)
        XCTAssertTrue(PushOnboarding.shouldShow(done: false, snapshot: fresh, criticalAsked: false))
        XCTAssertFalse(PushOnboarding.shouldShow(done: true, snapshot: fresh, criticalAsked: false))
        XCTAssertFalse(PushOnboarding.shouldShow(done: false, snapshot: snapshot(.authorized, critical: .enabled), criticalAsked: true))
    }

    // MARK: M8 test alert

    func testSecondsLeftRoundsUpAndStopsAtZero() {
        let at: Date = Date(timeIntervalSince1970: 1_000)
        XCTAssertEqual(TestAlertLogic.secondsLeft(firesAt: at, now: at.addingTimeInterval(-10)), 10)
        XCTAssertEqual(TestAlertLogic.secondsLeft(firesAt: at, now: at.addingTimeInterval(-2.2)), 3)
        XCTAssertEqual(TestAlertLogic.secondsLeft(firesAt: at, now: at), 0)
        XCTAssertEqual(TestAlertLogic.secondsLeft(firesAt: at, now: at.addingTimeInterval(5)), 0)
    }

    func testChecklist() {
        let start: [TestAlertStep] = TestAlertLogic.steps(sawLock: false, phase: .counting(firesAt: Date()))
        XCTAssertEqual(start.map { (step: TestAlertStep) -> TestAlertStep.State in step.state }, [.pending, .manual, .active])
        let done: [TestAlertStep] = TestAlertLogic.steps(sawLock: true, phase: .delivered)
        XCTAssertEqual(done.map { (step: TestAlertStep) -> TestAlertStep.State in step.state }, [.done, .manual, .done])
        XCTAssertEqual(done.last?.labelKey, "push.test.step.delivered")
        XCTAssertEqual(TestAlertLogic.steps(sawLock: false, phase: .failed).last?.state, .failed)
    }

    func testTestAlertBreaksThroughOnlyWithThePermission() {
        let critical: UNMutableNotificationContent = PushTestAlert.content(criticalAllowed: true)
        XCTAssertEqual(critical.interruptionLevel, .critical)
        XCTAssertTrue(PushTestAlert.isTest(critical.userInfo))
        XCTAssertNil(PushPayloadParser.parse(critical.userInfo), "never read as an incident")
        let plain: UNMutableNotificationContent = PushTestAlert.content(criticalAllowed: false)
        XCTAssertEqual(plain.interruptionLevel, .timeSensitive)
    }

    // MARK: strings

    private func keys(_ lang: String) throws -> Set<String> {
        let bundle: Bundle = Bundle(for: SessionManager.self)
        let path: String = try XCTUnwrap(bundle.path(forResource: PushText.table, ofType: "strings", inDirectory: nil, forLocalization: lang))
        let dict: NSDictionary = try XCTUnwrap(NSDictionary(contentsOfFile: path))
        return Set(dict.allKeys.compactMap { (key: Any) -> String? in key as? String })
    }

    func testRussianAndEnglishHaveTheSameKeys() throws {
        let ru: Set<String> = try keys("ru")
        let en: Set<String> = try keys("en")
        XCTAssertFalse(ru.isEmpty)
        XCTAssertEqual(ru.subtracting(en), [], "missing in en")
        XCTAssertEqual(en.subtracting(ru), [], "missing in ru")
    }

    func testActionTitlesAreRussianFirst() throws {
        let bundle: Bundle = Bundle(for: SessionManager.self)
        let path: String = try XCTUnwrap(bundle.path(forResource: PushText.table, ofType: "strings", inDirectory: nil, forLocalization: "ru"))
        let dict: NSDictionary = try XCTUnwrap(NSDictionary(contentsOfFile: path))
        XCTAssertEqual(dict["push.action.ack"] as? String, "Беру")
        XCTAssertEqual(dict["push.action.escalate"] as? String, "Эскалировать")
        XCTAssertEqual(dict["push.action.snooze"] as? String, "Отложить %ld мин")
    }
}
