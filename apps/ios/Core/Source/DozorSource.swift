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
    /// `expectLevel` is the `escalation_level` the caller saw; a stale one answers 200 with the current incident and pages nobody (T-232).
    func escalateIncident(id: String, expectLevel: Int?, idempotencyKey: String) async throws -> Incident
    func snoozeIncident(id: String, minutes: Int, idempotencyKey: String) async throws -> Incident
    func noteIncident(id: String, text: String, idempotencyKey: String) async throws -> IncidentEvent
    func resolveIncident(id: String, idempotencyKey: String) async throws -> Incident
    /// Sends one queued action with its own key (`action.id`). Only the status matters: a 2xx counts as sent even if the body
    /// cannot be read, so a damaged answer can never keep an applied action in the queue.
    func performQueued(_ action: QueuedAction) async throws

    // MARK: services (contracts/services, environments, checks, maintenance)

    /// `GET /environments`.
    func environments() async throws -> [DozorEnvironment]
    /// `GET /services`: `env` filters the list to one environment.
    func services(env: String?, cursor: String?, limit: Int) async throws -> ServicePage
    /// `GET /services/graph`: the nodes carry the current state of each service in an environment.
    func serviceGraph(env: String?) async throws -> ServiceGraphDTO
    /// `GET /services/{id}/checks`.
    func serviceChecks(serviceID: String, env: String?) async throws -> [CheckSummary]
    /// `POST /maintenance` with `suppress_alerts`: silences one service in ALL environments (the contract has no environment on a window).
    /// One key per action and one frozen plan per key.
    func silenceService(serviceID: String, plan: SilencePlan, idempotencyKey: String) async throws

    // MARK: on-call (contracts/oncall, orgs members)

    func schedules() async throws -> [Schedule]
    /// `GET /schedules/{id}/timeline`.
    func timeline(scheduleID: String, from: Date, to: Date) async throws -> Timeline
    /// Names for user ids. Empty when the company reference is not known to the app (see `HTTPDozorSource.orgRef`).
    func members() async throws -> [OrgMember]
    /// `POST /schedules/{id}/swap-requests`. One key per action.
    func createSwapRequest(scheduleID: String, toUserID: String, startsAt: Date, endsAt: Date, idempotencyKey: String) async throws -> SwapRequest

    // MARK: profile (contracts/me)

    func me() async throws -> Me
    /// `PATCH /me`: PATCH carries no Idempotency-Key.
    func updateMe(_ request: UpdateMeRequest) async throws -> Me
    func notificationRules() async throws -> UserRules
    /// `PUT /me/notification-rules` replaces the whole list; PUT carries no Idempotency-Key.
    func saveNotificationRules(_ rules: UserRules) async throws -> UserRules
}

/// Convenience calls with a fresh key (one-shot actions, tests).
extension DozorSource {
    /// An escalation without the level guard (the server then behaves as before T-232).
    func escalateIncident(id: String, idempotencyKey: String) async throws -> Incident {
        return try await escalateIncident(id: id, expectLevel: nil, idempotencyKey: idempotencyKey)
    }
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
    /// Company reference (uuid or slug) for `/orgs/{org}/members`. The session carries none yet, so it stays nil and `members()` is empty.
    var orgRef: String? = nil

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

    func escalateIncident(id: String, expectLevel: Int?, idempotencyKey: String) async throws -> Incident {
        let path: String = HTTPDozorSource.incidentPath(id, "/escalate")
        guard let level: Int = expectLevel else {
            let data: Data = try await client.perform(.post, path: path, authorized: true, idempotencyKey: idempotencyKey)
            return try APIClient.decode(Incident.self, from: data)
        }
        return try await client.send(.post, path: path, body: EscalateRequest(expectLevel: level), authorized: true, idempotencyKey: idempotencyKey, as: Incident.self)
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
            let path: String = HTTPDozorSource.incidentPath(id, "/escalate")
            if let level: Int = action.expectLevel {
                let body: Data = try JSONEncoder().encode(EscalateRequest(expectLevel: level))
                _ = try await client.perform(.post, path: path, body: body, authorized: true, idempotencyKey: action.id)
            } else {
                _ = try await client.perform(.post, path: path, authorized: true, idempotencyKey: action.id)
            }
        case .resolve:
            _ = try await client.perform(.post, path: HTTPDozorSource.incidentPath(id, "/resolve"), authorized: true, idempotencyKey: action.id)
        case .note:
            let body: Data = try JSONEncoder().encode(NoteRequest(text: action.noteText ?? ""))
            _ = try await client.perform(.post, path: HTTPDozorSource.incidentPath(id, "/notes"), body: body, authorized: true, idempotencyKey: action.id)
        }
    }

    // MARK: services

    /// A path segment: `/`, `?`, `#` and `%` are encoded, so an id can never add segments.
    static func segment(_ value: String) -> String {
        var allowed: CharacterSet = CharacterSet.urlPathAllowed
        allowed.remove(charactersIn: "/?#%")
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
    }

    static func servicesPath(env: String?, cursor: String?, limit: Int) -> String {
        var parts: [String] = ["limit=" + String(limit)]
        if let env: String = env, !env.isEmpty { parts.append("env=" + queryEncode(env)) }
        if let cursor: String = cursor, !cursor.isEmpty { parts.append("cursor=" + queryEncode(cursor)) }
        return "/api/v1/services?" + parts.joined(separator: "&")
    }

    static func graphPath(env: String?) -> String {
        if let env: String = env, !env.isEmpty { return "/api/v1/services/graph?env=" + queryEncode(env) }
        return "/api/v1/services/graph"
    }

    static func checksPath(serviceID: String, env: String?) -> String {
        let base: String = "/api/v1/services/" + segment(serviceID) + "/checks"
        if let env: String = env, !env.isEmpty { return base + "?env=" + queryEncode(env) }
        return base
    }

    static func timelinePath(scheduleID: String, from: Date, to: Date) -> String {
        return "/api/v1/schedules/" + segment(scheduleID) + "/timeline?from=" + queryEncode(DozorDate.format(from)) + "&to=" + queryEncode(DozorDate.format(to))
    }

    func environments() async throws -> [DozorEnvironment] {
        return try await client.get(path: "/api/v1/environments", as: [DozorEnvironment].self)
    }

    func services(env: String?, cursor: String?, limit: Int) async throws -> ServicePage {
        return try await client.get(path: HTTPDozorSource.servicesPath(env: env, cursor: cursor, limit: limit), as: ServicePage.self)
    }

    func serviceGraph(env: String?) async throws -> ServiceGraphDTO {
        return try await client.get(path: HTTPDozorSource.graphPath(env: env), as: ServiceGraphDTO.self)
    }

    func serviceChecks(serviceID: String, env: String?) async throws -> [CheckSummary] {
        return try await client.get(path: HTTPDozorSource.checksPath(serviceID: serviceID, env: env), as: [CheckSummary].self)
    }

    func silenceService(serviceID: String, plan: SilencePlan, idempotencyKey: String) async throws {
        let body: MaintenanceRequest = MaintenanceRequest(
            title: plan.title,
            startsAt: DozorDate.format(plan.startsAt),
            endsAt: DozorDate.format(plan.endsAt),
            serviceIDs: [serviceID],
            message: "",
            suppressAlerts: true
        )
        try await client.sendVoid(.post, path: "/api/v1/maintenance", body: body, authorized: true, idempotencyKey: idempotencyKey)
    }

    // MARK: on-call

    func schedules() async throws -> [Schedule] {
        return try await client.get(path: "/api/v1/schedules", as: [Schedule].self)
    }

    func timeline(scheduleID: String, from: Date, to: Date) async throws -> Timeline {
        return try await client.get(path: HTTPDozorSource.timelinePath(scheduleID: scheduleID, from: from, to: to), as: Timeline.self)
    }

    func members() async throws -> [OrgMember] {
        guard let org: String = orgRef, !org.isEmpty else { return [] }
        return try await client.get(path: "/api/v1/orgs/" + HTTPDozorSource.segment(org) + "/members", as: [OrgMember].self)
    }

    func createSwapRequest(scheduleID: String, toUserID: String, startsAt: Date, endsAt: Date, idempotencyKey: String) async throws -> SwapRequest {
        let body: SwapRequestInput = SwapRequestInput(toUserID: toUserID, startsAt: DozorDate.format(startsAt), endsAt: DozorDate.format(endsAt))
        return try await client.send(.post, path: "/api/v1/schedules/" + HTTPDozorSource.segment(scheduleID) + "/swap-requests", body: body, authorized: true, idempotencyKey: idempotencyKey, as: SwapRequest.self)
    }

    // MARK: profile

    func me() async throws -> Me {
        return try await client.get(path: "/api/v1/me", as: Me.self)
    }

    func updateMe(_ request: UpdateMeRequest) async throws -> Me {
        return try await client.send(.patch, path: "/api/v1/me", body: request, authorized: true, as: Me.self)
    }

    func notificationRules() async throws -> UserRules {
        return try await client.get(path: "/api/v1/me/notification-rules", as: UserRules.self)
    }

    func saveNotificationRules(_ rules: UserRules) async throws -> UserRules {
        return try await client.send(.put, path: "/api/v1/me/notification-rules", body: rules, authorized: true, as: UserRules.self)
    }
}
