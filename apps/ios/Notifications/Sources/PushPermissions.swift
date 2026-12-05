import Foundation
import SwiftUI
import UIKit
import UserNotifications

/// What iOS says about the app's notifications, reduced to what the screens need.
struct PushPermissionSnapshot: Equatable, Sendable {
    enum Authorization: Equatable, Sendable {
        case notDetermined
        case denied
        case authorized
        case provisional
        case ephemeral
    }

    enum Setting: Equatable, Sendable {
        case enabled
        case disabled
        /// The build has no entitlement for it (critical alerts need Apple's approval), or the device does not support it.
        case notSupported
    }

    var authorization: Authorization
    var critical: Setting
    var timeSensitive: Setting

    /// Notifications can reach the person (quietly or not).
    var canNotify: Bool {
        switch authorization {
        case .authorized, .provisional, .ephemeral: return true
        case .notDetermined, .denied: return false
        }
    }

    static let unknown: PushPermissionSnapshot = PushPermissionSnapshot(authorization: .notDetermined, critical: .disabled, timeSensitive: .disabled)
}

extension PushPermissionSnapshot {
    init(settings: UNNotificationSettings) {
        let authorization: Authorization
        switch settings.authorizationStatus {
        case .notDetermined: authorization = .notDetermined
        case .denied: authorization = .denied
        case .authorized: authorization = .authorized
        case .provisional: authorization = .provisional
        case .ephemeral: authorization = .ephemeral
        @unknown default: authorization = .denied
        }
        self.init(authorization: authorization, critical: PushPermissionSnapshot.setting(settings.criticalAlertSetting), timeSensitive: PushPermissionSnapshot.setting(settings.timeSensitiveSetting))
    }

    private static func setting(_ value: UNNotificationSetting) -> Setting {
        switch value {
        case .enabled: return .enabled
        case .disabled: return .disabled
        case .notSupported: return .notSupported
        @unknown default: return .disabled
        }
    }
}

/// One row of M7.
enum PermissionRowState: Equatable {
    case granted
    /// Not asked yet: the button asks.
    case notAsked
    /// Refused: only Settings can change it.
    case denied
    /// Not possible in this build (no critical alerts entitlement).
    case unavailable
}

/// What the main button of M7 does.
enum PermissionPrimaryAction: Equatable {
    /// Shows the system prompt(s).
    case request
    /// iOS will not ask again: open the app's notification settings.
    case openSettings
    /// Everything possible is granted: go on to the test alert.
    case proceed
}

/// Pure rules of M7. `criticalAsked` is true once the app has asked for critical alerts on this install: iOS cannot tell a
/// refused critical permission from one never asked when notifications themselves are allowed.
enum PushPermissionLogic {
    static func notificationsRow(_ snapshot: PushPermissionSnapshot) -> PermissionRowState {
        switch snapshot.authorization {
        case .notDetermined: return .notAsked
        case .denied: return .denied
        case .authorized, .provisional, .ephemeral: return .granted
        }
    }

    static func criticalRow(_ snapshot: PushPermissionSnapshot, criticalAsked: Bool) -> PermissionRowState {
        if snapshot.critical == .enabled { return .granted }
        if snapshot.critical == .notSupported { return .unavailable }
        switch snapshot.authorization {
        case .notDetermined: return .notAsked
        case .denied: return .denied
        case .authorized, .provisional, .ephemeral: return criticalAsked ? .denied : .notAsked
        }
    }

    static func primaryAction(_ snapshot: PushPermissionSnapshot, criticalAsked: Bool) -> PermissionPrimaryAction {
        switch snapshot.authorization {
        case .notDetermined: return .request
        case .denied: return .openSettings
        case .authorized, .provisional, .ephemeral: break
        }
        switch criticalRow(snapshot, criticalAsked: criticalAsked) {
        case .granted, .unavailable: return snapshot.authorization == .authorized ? .proceed : .request
        case .notAsked: return .request
        case .denied: return .openSettings
        }
    }

    /// Sent to the server as `critical_allowed`: the notifier only uses interruption level `critical` when this is true.
    static func criticalAllowed(_ snapshot: PushPermissionSnapshot) -> Bool {
        return snapshot.canNotify && snapshot.critical == .enabled
    }
}

/// Live permission state for M7, M8 and the profile.
@MainActor
final class PushPermissions: ObservableObject {
    static let criticalAskedKey: String = "dozor.push.criticalAsked"

    @Published private(set) var snapshot: PushPermissionSnapshot = PushPermissionSnapshot.unknown
    @Published private(set) var criticalAsked: Bool
    private let defaults: UserDefaults

    init(defaults: UserDefaults = UserDefaults.standard) {
        self.defaults = defaults
        self.criticalAsked = defaults.bool(forKey: PushPermissions.criticalAskedKey)
    }

    var primaryAction: PermissionPrimaryAction {
        return PushPermissionLogic.primaryAction(snapshot, criticalAsked: criticalAsked)
    }

    func refresh() async {
        let settings: UNNotificationSettings = await UNUserNotificationCenter.current().notificationSettings()
        snapshot = PushPermissionSnapshot(settings: settings)
    }

    /// One call asks for both: iOS shows the notification prompt and, with the entitlement, the separate critical alerts prompt.
    /// A refusal is not an error; the screens read the new state.
    func request() async {
        let options: UNAuthorizationOptions = [.alert, .sound, .badge, .criticalAlert]
        _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: options)
        criticalAsked = true
        defaults.set(true, forKey: PushPermissions.criticalAskedKey)
        await refresh()
        // A new permission (or a new critical flag) is told to the server.
        await PushRegistration.shared.refresh()
    }

    /// The app's notification settings page.
    func openSettings() {
        guard let url: URL = URL(string: UIApplication.openNotificationSettingsURLString) else { return }
        UIApplication.shared.open(url)
    }
}
