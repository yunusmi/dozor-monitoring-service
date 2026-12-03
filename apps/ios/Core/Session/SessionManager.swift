import Foundation
import SwiftUI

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

    @Published private(set) var state: State
    @Published private(set) var target: ServerTarget
    private(set) var source: DozorSource

    private let vault: SessionVault
    private let defaults: UserDefaults
    private let makeSource: (ServerTarget) -> DozorSource

    init(
        vault: SessionVault,
        defaults: UserDefaults = .standard,
        initialTarget: ServerTarget? = nil,
        makeSource: @escaping (ServerTarget) -> DozorSource
    ) {
        self.vault = vault
        self.defaults = defaults
        self.makeSource = makeSource
        let stored: ServerTarget? = defaults.string(forKey: SessionManager.targetDefaultsKey).flatMap { ServerTarget(storageValue: $0) }
        let resolved: ServerTarget = initialTarget ?? stored ?? BuildConfig.defaultTarget
        self.target = resolved
        self.source = makeSource(resolved)
        if let saved: StoredSession = vault.load() {
            self.state = .signedIn(saved.user)
        } else {
            self.state = .signedOut
        }
        NotificationCenter.default.addObserver(forName: .dozorSessionExpired, object: nil, queue: .main) { [weak self] (_: Notification) in
            Task { @MainActor [weak self] in
                self?.expireSession()
            }
        }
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
        try vault.save(StoredSession(user: response.user, tokens: tokens, savedAt: Date()))
        state = .signedIn(response.user)
    }

    /// Server-side revoke is best effort; local tokens are always removed.
    func signOut() async {
        if state != .signedOut {
            try? await source.revokeCurrentSession()
        }
        vault.clear()
        state = .signedOut
    }

    private func expireSession() {
        guard state != .signedOut else { return }
        vault.clear()
        state = .signedOut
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
        return SessionManager(vault: vault) { (target: ServerTarget) -> DozorSource in
            let client: APIClient = APIClient(baseURL: target.baseURL, accessToken: { vault.accessToken() })
            return HTTPDozorSource(client: client)
        }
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
