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

    // MARK: incidents (contracts/incidents)

    /// `GET /incidents`: newest first, `status` filters on the server, `cursor` continues a page.
    func listIncidents(status: IncidentStatus?, cursor: String?, limit: Int) async throws -> IncidentPage
    /// `GET /incidents/{id}`: the incident with events and grouped alerts.
    func incident(id: String) async throws -> IncidentDetail
    /// The calls below are POST: each carries the Idempotency-Key of one logical action (a queued action keeps its key).
    func ackIncident(id: String, source: ActionSource, idempotencyKey: String) async throws -> Incident
    func escalateIncident(id: String, idempotencyKey: String) async throws -> Incident
    func snoozeIncident(id: String, minutes: Int, idempotencyKey: String) async throws -> Incident
    func noteIncident(id: String, text: String, idempotencyKey: String) async throws -> IncidentEvent
    func resolveIncident(id: String, idempotencyKey: String) async throws -> Incident
    /// Sends one queued action with its own key (`action.id`). Only the status matters: a 2xx counts as sent even if the body
    /// cannot be read, so a damaged answer can never keep an applied action in the queue.
    func performQueued(_ action: QueuedAction) async throws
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

    // MARK: incidents

    /// Percent-encodes a query value: `+`, `&`, `=` and `#` would otherwise change the meaning of an opaque cursor.
    static func queryEncode(_ value: String) -> String {
        var allowed: CharacterSet = CharacterSet.urlQueryAllowed
        allowed.remove(charactersIn: "+&=#?%")
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
    }

    static func incidentsListPath(status: IncidentStatus?, cursor: String?, limit: Int) -> String {
        var parts: [String] = ["limit=" + String(limit)]
        if let status: IncidentStatus = status { parts.append("status=" + status.rawValue) }
        if let cursor: String = cursor, !cursor.isEmpty { parts.append("cursor=" + queryEncode(cursor)) }
        return "/api/v1/incidents?" + parts.joined(separator: "&")
    }

    /// A path segment: `/` is encoded too, so an id can never add segments.
    static func incidentPath(_ id: String, _ suffix: String = "") -> String {
        var allowed: CharacterSet = CharacterSet.urlPathAllowed
        allowed.remove(charactersIn: "/?#%")
        let segment: String = id.addingPercentEncoding(withAllowedCharacters: allowed) ?? id
        return "/api/v1/incidents/" + segment + suffix
    }

    func listIncidents(status: IncidentStatus?, cursor: String?, limit: Int) async throws -> IncidentPage {
        return try await client.get(path: HTTPDozorSource.incidentsListPath(status: status, cursor: cursor, limit: limit), as: IncidentPage.self)
    }

    func incident(id: String) async throws -> IncidentDetail {
        return try await client.get(path: HTTPDozorSource.incidentPath(id), as: IncidentDetail.self)
    }

    func ackIncident(id: String, source: ActionSource, idempotencyKey: String) async throws -> Incident {
        return try await client.send(.post, path: HTTPDozorSource.incidentPath(id, "/ack"), body: AckRequest(source: source.rawValue), authorized: true, idempotencyKey: idempotencyKey, as: Incident.self)
    }

    func escalateIncident(id: String, idempotencyKey: String) async throws -> Incident {
        let data: Data = try await client.perform(.post, path: HTTPDozorSource.incidentPath(id, "/escalate"), authorized: true, idempotencyKey: idempotencyKey)
        return try APIClient.decode(Incident.self, from: data)
    }

    func snoozeIncident(id: String, minutes: Int, idempotencyKey: String) async throws -> Incident {
        return try await client.send(.post, path: HTTPDozorSource.incidentPath(id, "/snooze"), body: SnoozeRequest(minutes: minutes), authorized: true, idempotencyKey: idempotencyKey, as: Incident.self)
    }

    func noteIncident(id: String, text: String, idempotencyKey: String) async throws -> IncidentEvent {
        return try await client.send(.post, path: HTTPDozorSource.incidentPath(id, "/notes"), body: NoteRequest(text: text), authorized: true, idempotencyKey: idempotencyKey, as: IncidentEvent.self)
    }

    func resolveIncident(id: String, idempotencyKey: String) async throws -> Incident {
        let data: Data = try await client.perform(.post, path: HTTPDozorSource.incidentPath(id, "/resolve"), authorized: true, idempotencyKey: idempotencyKey)
        return try APIClient.decode(Incident.self, from: data)
    }

    func performQueued(_ action: QueuedAction) async throws {
        let id: String = action.incidentID
        switch action.kind {
        case .ack:
            let body: Data = try JSONEncoder().encode(AckRequest(source: ActionSource.ios.rawValue))
            _ = try await client.perform(.post, path: HTTPDozorSource.incidentPath(id, "/ack"), body: body, authorized: true, idempotencyKey: action.id)
        case .escalate:
            _ = try await client.perform(.post, path: HTTPDozorSource.incidentPath(id, "/escalate"), authorized: true, idempotencyKey: action.id)
        case .resolve:
            _ = try await client.perform(.post, path: HTTPDozorSource.incidentPath(id, "/resolve"), authorized: true, idempotencyKey: action.id)
        case .note:
            let body: Data = try JSONEncoder().encode(NoteRequest(text: action.noteText ?? ""))
            _ = try await client.perform(.post, path: HTTPDozorSource.incidentPath(id, "/notes"), body: body, authorized: true, idempotencyKey: action.id)
        }
    }
}
