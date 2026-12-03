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

    enum ReadResult: Equatable {
        case none
        case session(StoredSession)
        /// The Keychain could not be read (for example before the first unlock): nothing is known, nothing must be deleted.
        case unavailable
    }

    /// Distinguishes "nothing stored" from "cannot read right now". A stored item that cannot be parsed is removed.
    func read() -> ReadResult {
        let data: Data?
        do {
            data = try keychain.data(forKey: SessionVault.itemKey)
        } catch {
            return .unavailable
        }
        guard let bytes: Data = data else { return .none }
        if let session: StoredSession = try? JSONDecoder().decode(StoredSession.self, from: bytes) {
            return .session(session)
        }
        try? keychain.remove(forKey: SessionVault.itemKey)
        return .none
    }

    /// The stored session, or nil when there is none or the Keychain is unreadable.
    func load() -> StoredSession? {
        if case .session(let session) = read() { return session }
        return nil
    }

    func accessToken() -> String? {
        return load()?.tokens.accessToken
    }

    func clear() {
        try? keychain.remove(forKey: SessionVault.itemKey)
    }
}
