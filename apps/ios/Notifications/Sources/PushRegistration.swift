import CryptoKit
import Foundation
import UIKit
import UserNotifications

/// Body of `POST /me/devices` (contracts/me `RegisterDeviceRequest`).
struct RegisterDeviceBody: Encodable, Equatable {
    let platform: String
    let pushToken: String
    let criticalAllowed: Bool

    enum CodingKeys: String, CodingKey {
        case platform
        case pushToken = "push_token"
        case criticalAllowed = "critical_allowed"
    }
}

/// The last registration that the server accepted. Only a hash: the push token itself is not kept outside the APNs callback.
struct DeviceRegistrationRecord: Codable, Equatable {
    let fingerprint: String
    let at: Date
}

/// Pure rules of the device registration.
enum DeviceRegistrationLogic {
    /// Registered again at least this often, so `last_seen_at` stays fresh and a device the server dropped comes back.
    static let refreshInterval: TimeInterval = 7 * 86_400

    /// APNs device token as lower-case hex.
    static func hexToken(_ data: Data) -> String {
        return data.map { (byte: UInt8) -> String in String(format: "%02x", byte) }.joined()
    }

    /// Changes when the account (server + user), the token or the critical permission changes: each of these needs a new call.
    static func fingerprint(owner: String, pushToken: String, criticalAllowed: Bool) -> String {
        let text: String = owner + "\n" + pushToken + "\n" + (criticalAllowed ? "1" : "0")
        return SHA256.hash(data: Data(text.utf8)).map { (byte: UInt8) -> String in String(format: "%02x", byte) }.joined()
    }

    /// `QueueOwner` is `<target storage>|<user id>`; the user id has no `|`, so the last one splits them.
    static func targetStorage(owner: String) -> String? {
        guard let bar: String.Index = owner.lastIndex(of: "|"), bar > owner.startIndex else { return nil }
        return String(owner[owner.startIndex..<bar])
    }

    static func needsRegistration(fingerprint: String, last: DeviceRegistrationRecord?, now: Date) -> Bool {
        guard let record: DeviceRegistrationRecord = last, record.fingerprint == fingerprint else { return true }
        let age: TimeInterval = now.timeIntervalSince(record.at)
        return age < 0 || age >= refreshInterval
    }
}

/// Registers this phone for push with the signed-in account (`POST /me/devices`, T-305 builds the route). Runs on launch, when
/// the app becomes active (the critical permission may have changed in Settings), on sign-in and when APNs hands a new token.
/// A failure is silent and tried again on the next of these occasions (a 404 while the route does not exist yet included).
@MainActor
final class PushRegistration {
    static let shared: PushRegistration = PushRegistration()

    static let recordKey: String = "dozor.push.registration"

    private let defaults: UserDefaults = UserDefaults.standard
    private var deviceToken: String?
    private var isRegistering: Bool = false
    private var needsAnotherPass: Bool = false
    private var askedAPNs: Bool = false
    private var activeObserver: NSObjectProtocol?

    private init() {}

    /// Called once at launch (DozorAppDelegate).
    func install() {
        guard activeObserver == nil, !PushSessionResolver.isDemo else { return }
        activeObserver = NotificationCenter.default.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { _ in
            MainActor.assumeIsolated {
                Task { await PushRegistration.shared.refresh() }
            }
        }
    }

    /// APNs gave a token (`application(_:didRegisterForRemoteNotificationsWithDeviceToken:)`).
    /// iOS calls it after every `registerForRemoteNotifications()`: only a new token starts a pass.
    func didRegister(deviceToken data: Data) {
        let hex: String = DeviceRegistrationLogic.hexToken(data)
        guard hex != deviceToken else { return }
        deviceToken = hex
        Task { await refresh() }
    }

    /// Asks APNs for the token when notifications are allowed (Apple: at every launch), then registers with the server if needed.
    /// One pass at a time; a call during a pass runs one more pass after it (a token can arrive while the first one waits).
    func refresh() async {
        guard !PushSessionResolver.isDemo else { return }
        guard !isRegistering else {
            needsAnotherPass = true
            return
        }
        isRegistering = true
        repeat {
            needsAnotherPass = false
            await registerOnce()
        } while needsAnotherPass
        isRegistering = false
    }

    private func registerOnce() async {
        let settings: UNNotificationSettings = await UNUserNotificationCenter.current().notificationSettings()
        let snapshot: PushPermissionSnapshot = PushPermissionSnapshot(settings: settings)
        guard snapshot.canNotify else { return }
        if !askedAPNs {
            // Once per launch: the answer comes back through `didRegister(deviceToken:)`.
            askedAPNs = true
            UIApplication.shared.registerForRemoteNotifications()
        }
        guard let token: String = deviceToken else { return }
        guard case .signedIn(let baseURL, let accessToken, let owner) = PushSessionResolver.live() else { return }
        let critical: Bool = PushPermissionLogic.criticalAllowed(snapshot)
        let fingerprint: String = DeviceRegistrationLogic.fingerprint(owner: owner, pushToken: token, criticalAllowed: critical)
        guard DeviceRegistrationLogic.needsRegistration(fingerprint: fingerprint, last: lastRecord(), now: Date()) else { return }
        let client: APIClient = APIClient(baseURL: baseURL, accessToken: { accessToken })
        let body: RegisterDeviceBody = RegisterDeviceBody(platform: "ios", pushToken: token, criticalAllowed: critical)
        do {
            try await client.sendVoid(.post, path: "/api/v1/me/devices", body: body, authorized: true)
            save(DeviceRegistrationRecord(fingerprint: fingerprint, at: Date()))
            // The server that sends this phone its pushes: notification actions use it while the Keychain cannot be read.
            if let storage: String = DeviceRegistrationLogic.targetStorage(owner: owner) {
                defaults.set(storage, forKey: PushSessionResolver.pushTargetKey)
            }
        } catch {
            // Tried again on the next launch, activation or sign-in.
        }
    }

    /// Sign-out: the next account registers afresh. The server-side device row stays (there is no DELETE /me/devices yet).
    func signedOut() {
        defaults.removeObject(forKey: PushRegistration.recordKey)
        defaults.removeObject(forKey: PushSessionResolver.pushTargetKey)
    }

    private func lastRecord() -> DeviceRegistrationRecord? {
        guard let data: Data = defaults.data(forKey: PushRegistration.recordKey) else { return nil }
        return try? JSONDecoder().decode(DeviceRegistrationRecord.self, from: data)
    }

    private func save(_ record: DeviceRegistrationRecord) {
        if let data: Data = try? JSONEncoder().encode(record) { defaults.set(data, forKey: PushRegistration.recordKey) }
    }
}
