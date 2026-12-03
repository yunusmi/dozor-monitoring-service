import Foundation

struct StoredSession: Codable, Equatable, Sendable {
    let user: SessionUser
    let tokens: MobileTokens
    let savedAt: Date
    /// `ServerTarget.storageValue` of the server that issued the tokens: they are only ever sent back to that server.
    let serverTarget: String
}

/// Persists the signed-in session (user + tokens) as one Keychain item. Tokens never go to UserDefaults or logs.
struct SessionVault: Sendable {
    static let itemKey: String = "session.v1"

    private let keychain: KeychainStoring

    init(keychain: KeychainStoring) {
        self.keychain = keychain
    }

    func save(_ session: StoredSession) throws {
        let data: Data = try JSONEncoder().encode(session)
        try keychain.set(data, forKey: SessionVault.itemKey)
    }

    /// Returns nil when nothing is stored or the item is unreadable; a corrupt item is removed so the app recovers to signed-out.
    func load() -> StoredSession? {
        guard let data: Data = try? keychain.data(forKey: SessionVault.itemKey) else { return nil }
        if let session: StoredSession = try? JSONDecoder().decode(StoredSession.self, from: data) {
            return session
        }
        try? keychain.remove(forKey: SessionVault.itemKey)
        return nil
    }

    func accessToken() -> String? {
        return load()?.tokens.accessToken
    }

    func clear() {
        try? keychain.remove(forKey: SessionVault.itemKey)
    }
}
