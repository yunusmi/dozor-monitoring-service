import Foundation
import UIKit

/// What a notification action (or the device registration) knows about the session, read straight from the Keychain:
/// iOS may run an action in a background launch where no screen, and possibly no `SessionManager`, exists.
enum PushSessionLookup: Equatable, Sendable {
    /// A stored session: its own server, its access token and the queue owner (server + user).
    case signedIn(baseURL: URL, accessToken: String, owner: String)
    /// Certainly nobody is signed in on this phone (or the stored session is a leftover of an earlier install).
    case signedOut
    /// The Keychain cannot be read now (before the first unlock). `baseURL` is the server this device registered with, if known.
    case unknown(baseURL: URL?)

    var baseURL: URL? {
        switch self {
        case .signedIn(let url, _, _): return url
        case .signedOut: return nil
        case .unknown(let url): return url
        }
    }
}

enum PushSessionResolver {
    /// UserDefaults key of the server the device was last registered with (a `ServerTarget.storageValue`, not secret).
    static let pushTargetKey: String = "dozor.push.target"

    /// Pure: the same rules as `SessionManager.restoreStoredSession`. A session in the Keychain of a fresh install (no install marker
    /// while protected data is readable) is a leftover and counts as signed out; a session whose server cannot be read is dropped there too.
    static func resolve(vault: SessionVault.ReadResult, installed: Bool, protectedDataAvailable: Bool, pushTarget: String?) -> PushSessionLookup {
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
            let target: ServerTarget? = pushTarget.flatMap { (raw: String) -> ServerTarget? in ServerTarget(storageValue: raw) }
            return .unknown(baseURL: target?.baseURL)
        }
    }

    /// The live lookup of the real app (system Keychain, standard defaults). Demo mode never uses it.
    /// On the main actor: `isProtectedDataAvailable` is read there (the Keychain read itself is short).
    @MainActor
    static func live() -> PushSessionLookup {
        let vault: SessionVault = SessionVault(keychain: SystemKeychain())
        let defaults: UserDefaults = UserDefaults.standard
        return resolve(
            vault: vault.read(),
            installed: defaults.bool(forKey: SessionManager.installMarkerKey),
            protectedDataAvailable: UIApplication.shared.isProtectedDataAvailable,
            pushTarget: defaults.string(forKey: pushTargetKey)
        )
    }

    static var isDemo: Bool {
        return ProcessInfo.processInfo.arguments.contains(AppBootstrap.demoLaunchArgument)
    }
}
