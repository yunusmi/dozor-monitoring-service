import Foundation
import UIKit
import UserNotifications

/// M8: a local test alert 10 seconds after the screen opens, sent the way a real critical alert comes (critical sound and
/// interruption level when the person allowed critical alerts, time-sensitive otherwise). It needs no server.
enum PushTestAlert {
    static let userInfoKey: String = "dozor_test"
    static let identifierPrefix: String = "dozor.test."
    /// "Через 10 секунд придёт тестовый алерт" (M8).
    static let delay: TimeInterval = 10

    static func isTest(_ userInfo: [AnyHashable: Any]) -> Bool {
        return (userInfo[userInfoKey] as? Bool) == true
    }

    static func content(criticalAllowed: Bool) -> UNMutableNotificationContent {
        let content: UNMutableNotificationContent = UNMutableNotificationContent()
        content.title = PushText.string("push.test.alertTitle")
        content.body = PushText.string("push.test.alertBody")
        content.userInfo = [userInfoKey: true]
        if criticalAllowed {
            content.interruptionLevel = .critical
            content.sound = UNNotificationSound.defaultCriticalSound(withAudioVolume: 1.0)
        } else {
            content.interruptionLevel = .timeSensitive
            content.sound = UNNotificationSound.default
        }
        return content
    }
}

/// Where the test is.
enum TestAlertPhase: Equatable {
    case idle
    /// Scheduled; fires at `firesAt`.
    case counting(firesAt: Date)
    /// Shown on screen or found among the delivered notifications.
    case delivered
    /// The notification could not be scheduled (notifications are off).
    case failed
}

/// One line of the M8 checklist.
struct TestAlertStep: Equatable, Identifiable {
    enum State: Equatable {
        case done
        case pending
        /// In progress (spinner).
        case active
        /// The app cannot check it: an instruction, not a check.
        case manual
        case failed
    }

    let id: String
    /// Key in Notifications.strings.
    let labelKey: String
    let state: State
}

/// Pure rules of M8.
enum TestAlertLogic {
    static func secondsLeft(firesAt: Date, now: Date) -> Int {
        return max(0, Int(firesAt.timeIntervalSince(now).rounded(.up)))
    }

    /// The checklist. Do Not Disturb (a Focus) cannot be read by the app without an extra entitlement: it stays an instruction.
    static func steps(sawLock: Bool, phase: TestAlertPhase) -> [TestAlertStep] {
        let lock: TestAlertStep = TestAlertStep(id: "lock", labelKey: "push.test.step.lock", state: sawLock ? .done : .pending)
        let focus: TestAlertStep = TestAlertStep(id: "focus", labelKey: "push.test.step.focus", state: .manual)
        let alert: TestAlertStep
        switch phase {
        case .idle: alert = TestAlertStep(id: "alert", labelKey: "push.test.step.wait", state: .pending)
        case .counting: alert = TestAlertStep(id: "alert", labelKey: "push.test.step.wait", state: .active)
        case .delivered: alert = TestAlertStep(id: "alert", labelKey: "push.test.step.delivered", state: .done)
        case .failed: alert = TestAlertStep(id: "alert", labelKey: "push.test.step.failed", state: .failed)
        }
        return [lock, focus, alert]
    }
}

/// Runs the M8 test: schedules the alert, watches for the screen lock and for the alert being shown.
@MainActor
final class TestAlertModel: ObservableObject {
    @Published private(set) var phase: TestAlertPhase = .idle
    /// The phone was locked while the test ran (protected data went away; needs a passcode).
    @Published private(set) var sawLock: Bool = false

    let clock: DozorClock
    private var requestID: String?
    private var observers: [NSObjectProtocol] = []

    init(clock: DozorClock = DozorClock.system) {
        self.clock = clock
        let center: NotificationCenter = NotificationCenter.default
        observers.append(center.addObserver(forName: UIApplication.protectedDataWillBecomeUnavailableNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.lockSeen() }
        })
        observers.append(center.addObserver(forName: .dozorTestAlertSeen, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.alertSeen() }
        })
        observers.append(center.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let model: TestAlertModel = self else { return }
                Task { await model.checkDelivered() }
            }
        })
    }

    deinit {
        for observer in observers { NotificationCenter.default.removeObserver(observer) }
    }

    var steps: [TestAlertStep] {
        return TestAlertLogic.steps(sawLock: sawLock, phase: phase)
    }

    /// Schedules a new test alert (a repeat replaces the previous one).
    func start(criticalAllowed: Bool) async {
        let center: UNUserNotificationCenter = UNUserNotificationCenter.current()
        if let old: String = requestID {
            center.removePendingNotificationRequests(withIdentifiers: [old])
        }
        let id: String = PushTestAlert.identifierPrefix + UUID().uuidString
        requestID = id
        sawLock = false
        let trigger: UNTimeIntervalNotificationTrigger = UNTimeIntervalNotificationTrigger(timeInterval: PushTestAlert.delay, repeats: false)
        let request: UNNotificationRequest = UNNotificationRequest(identifier: id, content: PushTestAlert.content(criticalAllowed: criticalAllowed), trigger: trigger)
        do {
            try await center.add(request)
            phase = .counting(firesAt: clock.now().addingTimeInterval(PushTestAlert.delay))
        } catch {
            phase = .failed
        }
    }

    /// Leaving the screen: a test that has not fired yet is withdrawn.
    func cancel() {
        if let id: String = requestID, case .counting = phase {
            UNUserNotificationCenter.current().removePendingNotificationRequests(withIdentifiers: [id])
        }
    }

    private func lockSeen() {
        if case .counting = phase { sawLock = true }
    }

    private func alertSeen() {
        if case .counting = phase { phase = .delivered }
    }

    /// Back from the lock screen: was the alert delivered meanwhile?
    func checkDelivered() async {
        guard case .counting = phase, let id: String = requestID else { return }
        let delivered: [UNNotification] = await UNUserNotificationCenter.current().deliveredNotifications()
        if delivered.contains(where: { (item: UNNotification) -> Bool in item.request.identifier == id }) {
            phase = .delivered
        }
    }
}
