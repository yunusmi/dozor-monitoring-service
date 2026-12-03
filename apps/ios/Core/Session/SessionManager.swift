import Foundation
import SwiftUI
import UIKit

enum L10n {
    /// Localized string by key (Localizable.strings, ru first).
    static func string(_ key: String) -> String {
        return NSLocalizedString(key, comment: "")
    }

    static func format(_ key: String, _ args: CVarArg...) -> String {
        return String(format: NSLocalizedString(key, comment: ""), arguments: args)
    }
}

/// Owns "who is signed in": restores the session from the Keychain, completes sign-in, signs out.
@MainActor
final class SessionManager: ObservableObject {
    enum State: Equatable {
        case signedOut
        case signedIn(SessionUser)
    }

    static let targetDefaultsKey: String = "dozor.server.target"

    /// Set once the app has run after an install. Keychain items survive an app reinstall, UserDefaults do not:
    /// a missing flag means a fresh install, so any leftover session is dropped.
    static let installMarkerKey: String = "dozor.installed"

    @Published private(set) var state: State
    @Published private(set) var target: ServerTarget
    private(set) var source: DozorSource

    private let vault: SessionVault
    private let defaults: UserDefaults
    private let makeSource: (ServerTarget) -> DozorSource
    private var expiryObserver: NSObjectProtocol?
    private var unlockObserver: NSObjectProtocol?
    /// True while the install check or the session read could not run (protected data locked, Keychain unreadable):
    /// the next `protectedDataBecameAvailable()` repeats them.
    private var needsReload: Bool = false
    /// Persistent offline queue of incident actions. Emptied whenever the session ends: another user must never send these.
    var queueStore: QueueStoring = InMemoryQueueStore()

    init(
        vault: SessionVault,
        defaults: UserDefaults = .standard,
        initialTarget: ServerTarget? = nil,
        protectedDataAvailable: Bool? = nil,
        makeSource: @escaping (ServerTarget) -> DozorSource
    ) {
        self.vault = vault
        self.defaults = defaults
        self.makeSource = makeSource
        let stored: ServerTarget? = defaults.string(forKey: SessionManager.targetDefaultsKey).flatMap { ServerTarget(storageValue: $0) }
        let resolved: ServerTarget = initialTarget ?? stored ?? BuildConfig.defaultTarget
        self.state = .signedOut
        self.target = resolved
        self.source = makeSource(resolved)
        // Before the first unlock (prewarm, background launch) UserDefaults and the Keychain may both be unreadable:
        // the fresh-install check is skipped then, and nothing is deleted.
        let dataAvailable: Bool = protectedDataAvailable ?? UIApplication.shared.isProtectedDataAvailable
        restoreStoredSession(protectedDataAvailable: dataAvailable)
        self.expiryObserver = NotificationCenter.default.addObserver(forName: .dozorSessionExpired, object: nil, queue: .main) { [weak self] (note: Notification) in
            let hash: Int? = note.userInfo?[dozorTokenHashKey] as? Int
            Task { @MainActor [weak self] in
                self?.expireSession(rejectedTokenHash: hash)
            }
        }
        self.unlockObserver = NotificationCenter.default.addObserver(forName: UIApplication.protectedDataDidBecomeAvailableNotification, object: nil, queue: .main) { [weak self] (_: Notification) in
            Task { @MainActor [weak self] in
                self?.protectedDataBecameAvailable()
            }
        }
    }

    /// Install check and session restore. The install marker is set only after a readable Keychain:
    /// an unreadable read leaves everything as it is and asks for a retry.
    private func restoreStoredSession(protectedDataAvailable: Bool) {
        needsReload = !protectedDataAvailable
        var result: SessionVault.ReadResult = vault.read()
        if protectedDataAvailable && !defaults.bool(forKey: SessionManager.installMarkerKey) {
            if case SessionVault.ReadResult.unavailable = result {
                needsReload = true
                return
            }
            // Fresh install: a Keychain item that survived the reinstall is dropped.
            vault.clear()
            defaults.set(true, forKey: SessionManager.installMarkerKey)
            result = SessionVault.ReadResult.none
        }
        switch result {
        case .session(let saved):
            if let sessionTarget: ServerTarget = ServerTarget(storageValue: saved.serverTarget) {
                // The session's own server wins: its tokens must never go to another host.
                if sessionTarget != target {
                    target = sessionTarget
                    source = makeSource(sessionTarget)
                }
                state = .signedIn(saved.user)
            } else {
                vault.clear()
                state = .signedOut
            }
        case .none:
            state = .signedOut
        case .unavailable:
            needsReload = true
        }
    }

    /// Protected data became readable (first unlock after boot): repeat the install check and the read that could not run earlier.
    func protectedDataBecameAvailable() {
        guard needsReload else { return }
        restoreStoredSession(protectedDataAvailable: true)
    }

    /// Picks the server (M1). Allowed only while signed out: tokens belong to one server.
    func select(target newTarget: ServerTarget) {
        guard state == .signedOut else { return }
        target = newTarget
        source = makeSource(newTarget)
        defaults.set(newTarget.storageValue, forKey: SessionManager.targetDefaultsKey)
    }

    /// Stores the tokens and enters the app. Throws if the server sent no tokens or the Keychain refused them.
    func complete(_ response: SessionResponse) throws {
        guard let tokens: MobileTokens = response.tokens else { throw APIError.invalidResponse }
        try vault.save(StoredSession(user: response.user, tokens: tokens, savedAt: Date(), serverTarget: target.storageValue))
        // A session saved by this install: a later install check must not treat it as a leftover.
        defaults.set(true, forKey: SessionManager.installMarkerKey)
        state = .signedIn(response.user)
    }

    /// Server-side revoke is best effort; local tokens are always removed.
    func signOut() async {
        if state != .signedOut {
            try? await source.revokeCurrentSession()
        }
        vault.clear()
        state = .signedOut
        queueStore.clear()
    }

    /// Expires the session only if the rejected token is the current one: a late 401 of an old token
    /// (for example a request started before a new sign-in) must not sign the user out again.
    func expireSession(rejectedTokenHash: Int?) {
        guard state != .signedOut, let hash: Int = rejectedTokenHash else { return }
        guard vault.accessToken()?.hashValue == hash else { return }
        vault.clear()
        state = .signedOut
        queueStore.clear()
    }
}

/// Wiring of the real and the demo stack.
enum AppBootstrap {
    static let demoLaunchArgument: String = "-dozorDemo"

    @MainActor
    static func makeSessionManager() -> SessionManager {
        if ProcessInfo.processInfo.arguments.contains(demoLaunchArgument) {
            return makeDemoSessionManager()
        }
        let vault: SessionVault = SessionVault(keychain: SystemKeychain())
        let manager: SessionManager = SessionManager(vault: vault) { (target: ServerTarget) -> DozorSource in
            let client: APIClient = APIClient(baseURL: target.baseURL, accessToken: { vault.accessToken() })
            return HTTPDozorSource(client: client)
        }
        manager.queueStore = FileQueueStore()
        return manager
    }

    /// Fake source and in-memory keychain: no network, nothing persisted on the device.
    @MainActor
    static func makeDemoSessionManager() -> SessionManager {
        let vault: SessionVault = SessionVault(keychain: InMemoryKeychain())
        let fake: FakeDozorSource = FakeDozorSource(latencyMilliseconds: 400)
        return SessionManager(vault: vault, defaults: UserDefaults(suiteName: "dev.dozor.demo") ?? .standard, initialTarget: .cloud(.ru)) { (_: ServerTarget) -> DozorSource in
            fake
        }
    }
}
