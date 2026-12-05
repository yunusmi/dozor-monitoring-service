import Foundation
import UIKit

/// What a notification action (or the device registration) knows about the session, read straight from the Keychain:
/// iOS may run an action in a background launch where no screen, and possibly no `SessionManager`, exists.
enum PushSessionLookup: Equatable, Sendable {
    /// A stored session: its own server, its access token and the owner (server + user, `QueueOwner`).
    case signedIn(baseURL: URL, accessToken: String, owner: String)
    /// Certainly nobody is signed in on this phone (or the stored session is a leftover of an earlier install).
    case signedOut
    /// The Keychain cannot be read now (the phone has not been unlocked since it started). UserDefaults cannot be read then
    /// either, so nothing is known about the server: the action is not sent.
    case unavailable
}

/// Who this phone is registered for with the server (`POST /me/devices`), and since when. Kept in UserDefaults; not secret.
struct PushDeviceOwner: Codable, Equatable, Sendable {
    /// `QueueOwner`: the server (`ServerTarget.storageValue`) and the user id.
    let owner: String
    /// When the registration for this owner started. A notification delivered earlier was meant for someone else.
    let since: Date
}

/// Everything an action checks before it sends anything.
struct PushActionContext: Equatable, Sendable {
    var session: PushSessionLookup
    var registered: PushDeviceOwner?
}

/// Pure rule that keeps a notification of one account from acting for another one (or going to another server).
///
/// The server keeps sending a device the pushes of whoever registered it (there is no unregister yet, Q-116), so after a
/// sign-out and a new sign-in the lock screen can hold pages of the previous account. Such a page must not be acted on:
/// its token would ack as the previous person, or its 401 fallback as the new one, or it would go to the new person's server.
/// An action is allowed only when the signed-in owner (server + user) is the one this phone is registered for, and the
/// notification arrived after that registration started.
enum PushOwnerGuard {
    static func allows(currentOwner: String, registered: PushDeviceOwner?, deliveredAt: Date) -> Bool {
        guard let device: PushDeviceOwner = registered, device.owner == currentOwner else { return false }
        return deliveredAt >= device.since
    }

    /// The record after a successful registration that STARTED at `startedAt`: the same owner keeps its first time,
    /// a new owner starts now (a push for it cannot exist before the server got this request).
    static func afterRegistration(previous: PushDeviceOwner?, owner: String, startedAt: Date) -> PushDeviceOwner {
        if let known: PushDeviceOwner = previous, known.owner == owner { return known }
        return PushDeviceOwner(owner: owner, since: startedAt)
    }
}

enum PushSessionResolver {
    /// UserDefaults key of `PushDeviceOwner`.
    static let deviceOwnerKey: String = "dozor.push.owner"

    /// Pure: the same rules as `SessionManager.restoreStoredSession`. A session in the Keychain of a fresh install (no install marker
    /// while protected data is readable) is a leftover and counts as signed out; a session whose server cannot be read is dropped there too.
    static func resolve(vault: SessionVault.ReadResult, installed: Bool, protectedDataAvailable: Bool) -> PushSessionLookup {
        switch vault {
        case .session(let saved):
            if protectedDataAvailable && !installed { return .signedOut }
            guard let target: ServerTarget = ServerTarget(storageValue: saved.serverTarget) else { return .signedOut }
            return .signedIn(
                baseURL: target.baseURL,
                accessToken: saved.tokens.accessToken,
                owner: QueueOwner.make(targetStorage: saved.serverTarget, userID: saved.user.id)
            )
        case .none:
            return .signedOut
        case .unavailable:
            return .unavailable
        }
    }

    /// The live lookup of the real app (system Keychain, standard defaults). Demo mode never uses it.
    /// On the main actor: `isProtectedDataAvailable` is read there (the Keychain read itself is short).
    @MainActor
    static func live() -> PushSessionLookup {
        let vault: SessionVault = SessionVault(keychain: SystemKeychain())
        return resolve(
            vault: vault.read(),
            installed: UserDefaults.standard.bool(forKey: SessionManager.installMarkerKey),
            protectedDataAvailable: UIApplication.shared.isProtectedDataAvailable
        )
    }

    @MainActor
    static func liveContext() -> PushActionContext {
        return PushActionContext(session: live(), registered: deviceOwner(UserDefaults.standard))
    }

    static func deviceOwner(_ defaults: UserDefaults) -> PushDeviceOwner? {
        guard let data: Data = defaults.data(forKey: deviceOwnerKey) else { return nil }
        return try? JSONDecoder().decode(PushDeviceOwner.self, from: data)
    }

    static func saveDeviceOwner(_ owner: PushDeviceOwner, to defaults: UserDefaults) {
        if let data: Data = try? JSONEncoder().encode(owner) { defaults.set(data, forKey: deviceOwnerKey) }
    }

    static var isDemo: Bool {
        return ProcessInfo.processInfo.arguments.contains(AppBootstrap.demoLaunchArgument)
    }
}
