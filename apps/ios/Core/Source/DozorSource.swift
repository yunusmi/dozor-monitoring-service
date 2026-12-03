import Foundation

/// What the app asks of the backend. Screens depend on this protocol only: the HTTP implementation talks to the server,
/// the fake one serves previews, unit tests and the demo mode.
protocol DozorSource: Sendable {
    /// `idempotencyKey` identifies one logical action: a retry of the same action must send the same key.
    func login(email: String, password: String, idempotencyKey: String) async throws -> LoginOutcome
    func signup(email: String, password: String, idempotencyKey: String) async throws
    func verifyEmail(email: String, code: String, idempotencyKey: String) async throws -> SessionResponse
    func submitMfa(ticket: String, factor: MfaFactor, idempotencyKey: String) async throws -> SessionResponse
    func requestPasswordReset(email: String, idempotencyKey: String) async throws
    /// Best effort server-side sign-out of the current session; the caller clears local tokens regardless of the result.
    func revokeCurrentSession() async throws
}

/// Convenience calls with a fresh key (one-shot actions, tests).
extension DozorSource {
    func login(email: String, password: String) async throws -> LoginOutcome {
        return try await login(email: email, password: password, idempotencyKey: UUID().uuidString)
    }
    func signup(email: String, password: String) async throws {
        try await signup(email: email, password: password, idempotencyKey: UUID().uuidString)
    }
    func verifyEmail(email: String, code: String) async throws -> SessionResponse {
        return try await verifyEmail(email: email, code: code, idempotencyKey: UUID().uuidString)
    }
    func submitMfa(ticket: String, factor: MfaFactor) async throws -> SessionResponse {
        return try await submitMfa(ticket: ticket, factor: factor, idempotencyKey: UUID().uuidString)
    }
    func requestPasswordReset(email: String) async throws {
        try await requestPasswordReset(email: email, idempotencyKey: UUID().uuidString)
    }
}

/// Real backend. Paths are the descriptor paths from packages/contracts (they already start with /api/v1).
struct HTTPDozorSource: DozorSource {
    let client: APIClient

    func login(email: String, password: String, idempotencyKey: String) async throws -> LoginOutcome {
        let dto: LoginResponseDTO = try await client.send(.post, path: "/api/v1/auth/login", body: LoginRequest(email: email, password: password), idempotencyKey: idempotencyKey, as: LoginResponseDTO.self)
        return try dto.outcome()
    }

    func signup(email: String, password: String, idempotencyKey: String) async throws {
        try await client.sendVoid(.post, path: "/api/v1/auth/signup", body: SignupRequest(email: email, password: password), idempotencyKey: idempotencyKey)
    }

    func verifyEmail(email: String, code: String, idempotencyKey: String) async throws -> SessionResponse {
        return try await client.send(.post, path: "/api/v1/auth/verify-email", body: VerifyEmailRequest(email: email, code: code), idempotencyKey: idempotencyKey, as: SessionResponse.self)
    }

    func submitMfa(ticket: String, factor: MfaFactor, idempotencyKey: String) async throws -> SessionResponse {
        let body: MfaRequest
        switch factor {
        case .totp(let code): body = MfaRequest(ticket: ticket, code: code, backupCode: nil)
        case .backup(let code): body = MfaRequest(ticket: ticket, code: nil, backupCode: code)
        }
        return try await client.send(.post, path: "/api/v1/auth/mfa", body: body, idempotencyKey: idempotencyKey, as: SessionResponse.self)
    }

    func requestPasswordReset(email: String, idempotencyKey: String) async throws {
        try await client.sendVoid(.post, path: "/api/v1/auth/password/forgot", body: ForgotPasswordRequest(email: email), idempotencyKey: idempotencyKey)
    }

    func revokeCurrentSession() async throws {
        let sessions: [SessionInfoDTO] = try await client.get(path: "/api/v1/me/sessions", as: [SessionInfoDTO].self)
        guard let current: SessionInfoDTO = sessions.first(where: { $0.current }) else { return }
        _ = try await client.perform(.delete, path: "/api/v1/me/sessions/" + current.id, authorized: true)
    }
}
