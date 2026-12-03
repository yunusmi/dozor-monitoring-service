import Foundation

/// In-memory backend for previews, tests and the demo mode. Mirrors the server rules that matter to the UI.
/// Demo accounts (password for all: `demo-password-123`):
///   demo@dozor.dev   plain account
///   mfa@dozor.dev    asks for the second factor; TOTP `123456`, backup codes `backup-0001`, `backup-0002` (single use)
///   new@dozor.dev    unverified: login answers email_not_verified; the email code is `123456`
actor FakeDozorSource: DozorSource {
    static let demoPassword: String = "demo-password-123"
    static let validCode: String = "123456"

    struct Account {
        var password: String
        var verified: Bool
        var mfaEnabled: Bool
        var backupCodes: Set<String>
    }

    private(set) var accounts: [String: Account]
    private(set) var calls: [String] = []
    /// Keys received per call, in order (tests check that a retry reuses the key).
    private(set) var keys: [String] = []
    private(set) var revokeCount: Int = 0
    /// Delay before every answer, so the demo shows busy states (tests keep 0).
    private let latency: UInt64
    /// When set, the next call throws it once.
    var nextError: APIError?

    init(latencyMilliseconds: UInt64 = 0) {
        self.latency = latencyMilliseconds * 1_000_000
        self.accounts = [
            "demo@dozor.dev": Account(password: FakeDozorSource.demoPassword, verified: true, mfaEnabled: false, backupCodes: []),
            "mfa@dozor.dev": Account(password: FakeDozorSource.demoPassword, verified: true, mfaEnabled: true, backupCodes: ["backup-0001", "backup-0002"]),
            "new@dozor.dev": Account(password: FakeDozorSource.demoPassword, verified: false, mfaEnabled: false, backupCodes: [])
        ]
    }

    func setNextError(_ error: APIError?) {
        nextError = error
    }

    private func begin(_ name: String) async throws {
        calls.append(name)
        if latency > 0 { try? await Task.sleep(nanoseconds: latency) }
        if let error: APIError = nextError {
            nextError = nil
            throw error
        }
    }

    private func fail(_ status: Int, _ code: String) -> APIError {
        return APIError.server(status: status, code: code, message: code, field: nil)
    }

    private func session(for email: String) -> SessionResponse {
        let user: SessionUser = SessionUser(id: "00000000-0000-4000-8000-000000000001", email: email, name: nil, locale: "ru", timezone: "Europe/Moscow")
        let tokens: MobileTokens = MobileTokens(accessToken: "fake-access-" + UUID().uuidString, refreshToken: "fake-refresh-" + UUID().uuidString, expiresIn: 900)
        return SessionResponse(user: user, tokens: tokens)
    }

    private func normalized(_ email: String) -> String {
        return email.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    func login(email: String, password: String, idempotencyKey: String) async throws -> LoginOutcome {
        keys.append(idempotencyKey)
        try await begin("login")
        let key: String = normalized(email)
        guard let account: Account = accounts[key], account.password == password else { throw fail(401, "invalid_credentials") }
        guard account.verified else { throw fail(403, "email_not_verified") }
        if account.mfaEnabled { return .mfaRequired(ticket: "fake-ticket:" + key) }
        return .session(session(for: key))
    }

    func signup(email: String, password: String, idempotencyKey: String) async throws {
        keys.append(idempotencyKey)
        try await begin("signup")
        let key: String = normalized(email)
        guard accounts[key] == nil else { throw fail(409, "email_taken") }
        guard password.utf16.count >= 12 else { throw fail(422, "password_weak") }
        accounts[key] = Account(password: password, verified: false, mfaEnabled: false, backupCodes: [])
    }

    func verifyEmail(email: String, code: String, idempotencyKey: String) async throws -> SessionResponse {
        keys.append(idempotencyKey)
        try await begin("verifyEmail")
        let key: String = normalized(email)
        guard var account: Account = accounts[key] else { throw fail(422, "invalid_code") }
        guard code == FakeDozorSource.validCode else { throw fail(422, "invalid_code") }
        account.verified = true
        accounts[key] = account
        return session(for: key)
    }

    func submitMfa(ticket: String, factor: MfaFactor, idempotencyKey: String) async throws -> SessionResponse {
        keys.append(idempotencyKey)
        try await begin("submitMfa")
        let prefix: String = "fake-ticket:"
        guard ticket.hasPrefix(prefix) else { throw fail(401, "token_invalid") }
        let key: String = String(ticket.dropFirst(prefix.count))
        guard var account: Account = accounts[key], account.mfaEnabled else { throw fail(401, "token_invalid") }
        switch factor {
        case .totp(let code):
            guard code == FakeDozorSource.validCode else { throw fail(422, "invalid_code") }
        case .backup(let code):
            guard account.backupCodes.contains(code) else { throw fail(422, "invalid_code") }
            account.backupCodes.remove(code)
            accounts[key] = account
        }
        return session(for: key)
    }

    func requestPasswordReset(email: String, idempotencyKey: String) async throws {
        keys.append(idempotencyKey)
        try await begin("requestPasswordReset")
        // always accepted: no account enumeration (API: always 202)
    }

    func revokeCurrentSession() async throws {
        try await begin("revokeCurrentSession")
        revokeCount += 1
    }
}
