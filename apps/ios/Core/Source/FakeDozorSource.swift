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

    // Incidents (demo data below). Newest first.
    private(set) var incidents: [Incident]
    private var eventsByIncident: [String: [IncidentEvent]]
    /// Answers already given per Idempotency-Key: a repeat of the same key returns the same answer and changes nothing.
    private var replies: [String: Incident]
    private var noteReplies: [String: IncidentEvent]
    private(set) var snoozes: [(incidentID: String, minutes: Int)] = []
    private let now: @Sendable () -> Date

    // Services, on-call and profile (demo data in `+ Demo` below).
    static let demoOrgMembers: [OrgMember] = [
        OrgMember(userID: "00000000-0000-4000-8000-000000000001", email: "demo@dozor.dev", name: nil),
        OrgMember(userID: "00000000-0000-4000-8000-000000000002", email: "mark@padelapp.club", name: "Марк Лебедев"),
        OrgMember(userID: "00000000-0000-4000-8000-000000000003", email: "igor@padelapp.club", name: "Игорь Савин"),
        OrgMember(userID: "00000000-0000-4000-8000-000000000004", email: "anna@padelapp.club", name: "Аня Ковалёва")
    ]
    static let demoScheduleID: String = "00000000-0000-4000-8000-0000000005c1"
    static let demoPrimaryLayerID: String = "00000000-0000-4000-8000-0000000005a1"
    static let demoSecondaryLayerID: String = "00000000-0000-4000-8000-0000000005a2"
    static let demoGatewayID: String = "00000000-0000-4000-8000-000000000501"
    private(set) var silences: [(serviceID: String, plan: SilencePlan)] = []
    private var silenceBodies: [String: (serviceID: String, plan: SilencePlan)] = [:]
    private(set) var swapRequests: [SwapRequest] = []
    private var swapReplies: [String: SwapRequest] = [:]
    private(set) var meState: Me = Me(id: "00000000-0000-4000-8000-000000000001", email: "demo@dozor.dev", name: nil, locale: "ru", timezone: "Europe/Moscow", mfaEnabled: false)
    private(set) var rulesState: [UserRule] = [
        UserRule(severity: "critical", steps: [NotificationStep(channel: "push", delaySeconds: 0)], quietHours: nil, onlyOnShift: true),
        UserRule(severity: "warning", steps: [NotificationStep(channel: "push", delaySeconds: 0)], quietHours: nil, onlyOnShift: true)
    ]

    init(latencyMilliseconds: UInt64 = 0, now: @escaping @Sendable () -> Date = { Date() }) {
        self.latency = latencyMilliseconds * 1_000_000
        self.now = now
        self.replies = [:]
        self.noteReplies = [:]
        let seeded: (incidents: [Incident], events: [String: [IncidentEvent]]) = FakeDozorSource.demoIncidents(now: now())
        self.incidents = seeded.incidents
        self.eventsByIncident = seeded.events
        self.accounts = [
            "demo@dozor.dev": Account(password: FakeDozorSource.demoPassword, verified: true, mfaEnabled: false, backupCodes: []),
            "mfa@dozor.dev": Account(password: FakeDozorSource.demoPassword, verified: true, mfaEnabled: true, backupCodes: ["backup-0001", "backup-0002"]),
            "new@dozor.dev": Account(password: FakeDozorSource.demoPassword, verified: false, mfaEnabled: false, backupCodes: [])
        ]
    }

    func setNextError(_ error: APIError?) {
        nextError = error
    }

    /// The error is thrown by the call after the next `calls` calls (tests of ordered sends).
    func setNextErrorAfter(calls: Int, _ error: APIError) {
        delayedError = (skip: max(0, calls), error: error)
    }
    private var delayedError: (skip: Int, error: APIError)?

    private func begin(_ name: String) async throws {
        calls.append(name)
        if latency > 0 { try? await Task.sleep(nanoseconds: latency) }
        if let error: APIError = nextError {
            nextError = nil
            throw error
        }
        if let delayed = delayedError {
            if delayed.skip == 0 {
                delayedError = nil
                throw delayed.error
            }
            delayedError = (skip: delayed.skip - 1, error: delayed.error)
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

    // MARK: incidents

    static let demoUserID: String = "00000000-0000-4000-8000-000000000001"
    static let demoEnvID: String = "00000000-0000-4000-8000-0000000000e1"
    static let criticalIncidentID: String = "00000000-0000-4000-8000-000000000147"
    static let warningIncidentID: String = "00000000-0000-4000-8000-000000000146"
    static let resolvedIncidentID: String = "00000000-0000-4000-8000-000000000145"
    static let olderResolvedIncidentID: String = "00000000-0000-4000-8000-000000000144"

    /// Demo incidents after the prototype: INC-147 critical (the escalation timer runs), INC-146 warning, two resolved.
    static func demoIncidents(now: Date) -> (incidents: [Incident], events: [String: [IncidentEvent]]) {
        func event(_ n: Int, _ incident: String, _ ago: TimeInterval, _ type: String, text: String? = nil) -> IncidentEvent {
            let payload: JSONValue = text.map { JSONValue.object(["text": JSONValue.string($0)]) } ?? JSONValue.null
            return IncidentEvent(id: incident + "-ev" + String(n), at: now.addingTimeInterval(-ago), type: type, actorID: nil, data: payload)
        }
        let critical: Incident = Incident(
            id: criticalIncidentID, number: 147, envID: demoEnvID, rootCheckID: nil, rootServiceID: nil, severity: .critical, status: .triggered,
            title: "gateway: /push-api/health -> 503", startedAt: now.addingTimeInterval(-14 * 60), ackedAt: nil, ackedBy: nil, resolvedAt: nil,
            escalated: false, lastNotifiedAt: now.addingTimeInterval(-60), policyID: nil, escalateAt: now.addingTimeInterval(5 * 60))
        let warning: Incident = Incident(
            id: warningIncidentID, number: 146, envID: demoEnvID, rootCheckID: nil, rootServiceID: nil, severity: .warning, status: .triggered,
            title: "SSL auth.padelapp.club: 9 days left", startedAt: now.addingTimeInterval(-9 * 3600), ackedAt: nil, ackedBy: nil, resolvedAt: nil,
            escalated: false, lastNotifiedAt: nil, policyID: nil, escalateAt: now.addingTimeInterval(20 * 60))
        let resolved: Incident = Incident(
            id: resolvedIncidentID, number: 145, envID: demoEnvID, rootCheckID: nil, rootServiceID: nil, severity: .warning, status: .resolved,
            title: "mailer: timeout 5000 ms", startedAt: now.addingTimeInterval(-26 * 3600), ackedAt: nil, ackedBy: nil,
            resolvedAt: now.addingTimeInterval(-26 * 3600 + 120), escalated: false, lastNotifiedAt: nil, policyID: nil, escalateAt: nil)
        let older: Incident = Incident(
            id: olderResolvedIncidentID, number: 144, envID: demoEnvID, rootCheckID: nil, rootServiceID: nil, severity: .critical, status: .resolved,
            title: "Disk / on main: 91%", startedAt: now.addingTimeInterval(-5 * 86_400), ackedAt: now.addingTimeInterval(-5 * 86_400 + 300), ackedBy: demoUserID,
            resolvedAt: now.addingTimeInterval(-5 * 86_400 + 48 * 60), escalated: false, lastNotifiedAt: nil, policyID: nil, escalateAt: nil)
        let events: [String: [IncidentEvent]] = [
            criticalIncidentID: [
                event(1, criticalIncidentID, 14 * 60, "opened"),
                event(2, criticalIncidentID, 14 * 60 - 5, "notified"),
                event(3, criticalIncidentID, 9 * 60, "grouped")
            ],
            warningIncidentID: [
                event(1, warningIncidentID, 9 * 3600, "opened"),
                event(2, warningIncidentID, 9 * 3600 - 5, "notified")
            ],
            resolvedIncidentID: [
                event(1, resolvedIncidentID, 26 * 3600, "opened"),
                event(2, resolvedIncidentID, 26 * 3600 - 120, "resolved")
            ],
            olderResolvedIncidentID: [
                event(1, olderResolvedIncidentID, 5 * 86_400, "opened"),
                event(2, olderResolvedIncidentID, 5 * 86_400 - 300, "acked"),
                event(3, olderResolvedIncidentID, 5 * 86_400 - 600, "note", text: "Cleaned old logs"),
                event(4, olderResolvedIncidentID, 5 * 86_400 - 48 * 60, "resolved")
            ]
        ]
        return ([critical, warning, resolved, older], events)
    }

    func listIncidents(status: IncidentStatus?, cursor: String?, limit: Int) async throws -> IncidentPage {
        try await begin("listIncidents")
        let filtered: [Incident] = incidents.filter { (item: Incident) -> Bool in status == nil || item.status == status }
        let start: Int = cursor.flatMap { Int($0) } ?? 0
        let size: Int = max(1, limit)
        guard start >= 0, start <= filtered.count else { throw fail(422, "validation_failed") }
        let end: Int = min(filtered.count, start + size)
        let next: String? = end < filtered.count ? String(end) : nil
        return IncidentPage(items: Array(filtered[start..<end]), nextCursor: next)
    }

    func incident(id: String) async throws -> IncidentDetail {
        try await begin("incident")
        guard let found: Incident = incidents.first(where: { $0.id == id }) else { throw fail(404, "not_found") }
        let alerts: [IncidentAlert] = [IncidentAlert(checkID: "00000000-0000-4000-8000-0000000000c1", firstAt: found.startedAt, lastAt: found.startedAt, count: 1)]
        return IncidentDetail(incident: found, events: eventsByIncident[id] ?? [], eventsNextCursor: nil, alerts: alerts)
    }

    private func index(of id: String) throws -> Int {
        guard let position: Int = incidents.firstIndex(where: { $0.id == id }) else { throw fail(404, "not_found") }
        return position
    }

    private func record(_ type: String, for id: String, text: String? = nil) -> IncidentEvent {
        let payload: JSONValue = text.map { JSONValue.object(["text": JSONValue.string($0)]) } ?? JSONValue.null
        var list: [IncidentEvent] = eventsByIncident[id] ?? []
        let created: IncidentEvent = IncidentEvent(id: id + "-ev" + String(list.count + 1), at: now(), type: type, actorID: FakeDozorSource.demoUserID, data: payload)
        list.append(created)
        eventsByIncident[id] = list
        return created
    }

    func ackIncident(id: String, source: ActionSource, idempotencyKey: String) async throws -> Incident {
        keys.append(idempotencyKey)
        try await begin("ackIncident")
        if let done: Incident = replies[idempotencyKey] { return done }
        let position: Int = try index(of: id)
        var item: Incident = incidents[position]
        guard item.status != .resolved else { throw fail(409, "conflict") }
        if item.status == .triggered {
            item.status = .acknowledged
            item.ackedAt = now()
            item.ackedBy = FakeDozorSource.demoUserID
            item.escalateAt = nil
            _ = record("acked", for: id)
        }
        incidents[position] = item
        replies[idempotencyKey] = item
        return item
    }

    func escalateIncident(id: String, idempotencyKey: String) async throws -> Incident {
        return try await escalateIncident(id: id, expectLevel: nil, idempotencyKey: idempotencyKey)
    }

    /// Escalate with the T-232 guard: `expectLevel` is the level the caller saw; if it differs from the current one the
    /// current incident is returned unchanged (HTTP 200 on the real server).
    func escalateIncident(id: String, expectLevel: Int?, idempotencyKey: String) async throws -> Incident {
        keys.append(idempotencyKey)
        try await begin("escalateIncident")
        if let done: Incident = replies[idempotencyKey] { return done }
        let position: Int = try index(of: id)
        var item: Incident = incidents[position]
        // Q-40: an acknowledged incident can still be escalated by hand; a resolved one cannot.
        guard item.status != .resolved else { throw fail(409, "conflict") }
        // T-232: a stale level answers with the current incident and changes nothing.
        if let seen: Int = expectLevel, seen != item.escalationLevel {
            replies[idempotencyKey] = item
            return item
        }
        item.escalated = true
        item.escalationLevel += 1
        if item.status == .triggered { item.escalateAt = now().addingTimeInterval(5 * 60) }
        _ = record("escalated", for: id)
        incidents[position] = item
        replies[idempotencyKey] = item
        return item
    }

    func snoozeIncident(id: String, minutes: Int, idempotencyKey: String) async throws -> Incident {
        keys.append(idempotencyKey)
        try await begin("snoozeIncident")
        guard minutes >= 1 && minutes <= IncidentLimits.maxSnoozeMinutes else { throw fail(422, "validation_failed") }
        let position: Int = try index(of: id)
        snoozes.append((incidentID: id, minutes: minutes))
        // Snooze mutes only this person's non-critical notifications (Q-40): the incident itself does not change.
        return incidents[position]
    }

    func noteIncident(id: String, text: String, idempotencyKey: String) async throws -> IncidentEvent {
        keys.append(idempotencyKey)
        try await begin("noteIncident")
        if let done: IncidentEvent = noteReplies[idempotencyKey] { return done }
        _ = try index(of: id)
        let trimmed: String = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= IncidentLimits.maxNoteLength else { throw fail(422, "validation_failed") }
        let created: IncidentEvent = record("note", for: id, text: trimmed)
        noteReplies[idempotencyKey] = created
        return created
    }

    func resolveIncident(id: String, idempotencyKey: String) async throws -> Incident {
        keys.append(idempotencyKey)
        try await begin("resolveIncident")
        if let done: Incident = replies[idempotencyKey] { return done }
        let position: Int = try index(of: id)
        var item: Incident = incidents[position]
        if item.status != .resolved {
            item.status = .resolved
            item.resolvedAt = now()
            item.escalateAt = nil
            _ = record("resolved", for: id)
        }
        incidents[position] = item
        replies[idempotencyKey] = item
        return item
    }
}

// MARK: services, on-call, profile (demo)

extension FakeDozorSource {
    func environments() async throws -> [DozorEnvironment] {
        try await begin("environments")
        return [
            DozorEnvironment(id: FakeDozorSource.demoEnvID, name: "production", key: "production", oncallEnabled: true),
            DozorEnvironment(id: "00000000-0000-4000-8000-0000000000e2", name: "staging", key: "staging", oncallEnabled: false),
            DozorEnvironment(id: "00000000-0000-4000-8000-0000000000e3", name: "development", key: "development", oncallEnabled: false)
        ]
    }

    /// (name, type, state) of the demo services after the mockup M3.
    private static let demoServiceTable: [(String, String, ServiceState)] = [
        ("gateway", "http", .critical), ("auth", "http", .ok), ("sso", "http", .ok), ("group-chats", "http", .ok),
        ("postgresql", "postgres", .ok), ("redis", "redis", .ok), ("rabbitmq", "rabbitmq", .ok), ("main", "server", .ok)
    ]

    static func demoServiceID(_ index: Int) -> String {
        return "00000000-0000-4000-8000-0000000005" + String(format: "%02ld", index + 1)
    }

    func services(env: String?, cursor: String?, limit: Int) async throws -> ServicePage {
        try await begin("services")
        // The staging and development environments hold no demo services.
        if let env: String = env, env != FakeDozorSource.demoEnvID { return ServicePage(items: [], nextCursor: nil) }
        let all: [Service] = FakeDozorSource.demoServiceTable.enumerated().map { (pair: (offset: Int, element: (String, String, ServiceState))) -> Service in
            let offset: Int = pair.offset
            let row: (String, String, ServiceState) = pair.element
            return Service(id: FakeDozorSource.demoServiceID(offset), name: row.0, type: row.1, ownerTeam: "Backend",
                    envs: [ServiceEnvLink(envID: FakeDozorSource.demoEnvID, baseURL: row.0 + ".padelapp.club", enabled: true)])
        }
        let start: Int = cursor.flatMap { Int($0) } ?? 0
        guard start >= 0, start <= all.count else { throw fail(422, "validation_failed") }
        let end: Int = min(all.count, start + max(1, limit))
        return ServicePage(items: Array(all[start..<end]), nextCursor: end < all.count ? String(end) : nil)
    }

    func serviceGraph(env: String?) async throws -> ServiceGraphDTO {
        try await begin("serviceGraph")
        if let env: String = env, env != FakeDozorSource.demoEnvID { return ServiceGraphDTO(nodes: []) }
        let nodes: [ServiceGraphNode] = FakeDozorSource.demoServiceTable.enumerated().map { (pair: (offset: Int, element: (String, String, ServiceState))) -> ServiceGraphNode in
            return ServiceGraphNode(id: FakeDozorSource.demoServiceID(pair.offset), state: pair.element.2)
        }
        return ServiceGraphDTO(nodes: nodes)
    }

    func serviceChecks(serviceID: String, env: String?) async throws -> [CheckSummary] {
        try await begin("serviceChecks")
        guard serviceID == FakeDozorSource.demoServiceID(0) else {
            return [CheckSummary(id: serviceID + "-c1", kind: "http", severity: .critical, intervalSeconds: 30, target: "GET /health")]
        }
        let paths: [String] = ["GET /api", "GET /push-api/health", "GET /notifications-api/health", "POST /api/v1/ping"]
        return paths.enumerated().map { (pair: (offset: Int, element: String)) -> CheckSummary in
            return CheckSummary(id: serviceID + "-c" + String(pair.offset + 1), kind: "http", severity: .critical, intervalSeconds: 30, target: pair.element)
        }
    }

    func silenceService(serviceID: String, plan: SilencePlan, idempotencyKey: String) async throws {
        keys.append(idempotencyKey)
        try await begin("silenceService")
        guard plan.endsAt > plan.startsAt else { throw fail(422, "validation_failed") }
        if let earlier = silenceBodies[idempotencyKey] {
            // Same key, same body: the answer repeats. Same key, another body: the server refuses it.
            if earlier.serviceID == serviceID && earlier.plan == plan { return }
            throw fail(409, "idempotency_conflict")
        }
        silenceBodies[idempotencyKey] = (serviceID: serviceID, plan: plan)
        silences.append((serviceID: serviceID, plan: plan))
    }

    // MARK: on-call

    private func demoSchedule() -> Schedule {
        let ids: [String] = FakeDozorSource.demoOrgMembers.map { (member: OrgMember) -> String in member.userID }
        let primary: ScheduleLayer = ScheduleLayer(id: FakeDozorSource.demoPrimaryLayerID, kind: .primary, rotationDays: 7, members: [ids[1], ids[0], ids[3]], offsetDays: 0)
        let secondary: ScheduleLayer = ScheduleLayer(id: FakeDozorSource.demoSecondaryLayerID, kind: .secondary, rotationDays: 7, members: [ids[2], ids[3], ids[1]], offsetDays: 0)
        return Schedule(id: FakeDozorSource.demoScheduleID, name: "Backend", team: "Backend", timezone: "Europe/Moscow",
                        anchorDate: "2026-01-02", handoffDow: 5, handoffTime: "10:00", layers: [primary, secondary])
    }

    func schedules() async throws -> [Schedule] {
        try await begin("schedules")
        return [demoSchedule()]
    }

    /// Weekly shifts that hand over on `handoffDow` at `handoffTime` in the schedule zone. The shift that runs "now" is the first member,
    /// so the demo viewer (second in the primary layer) is on call next. Handover moments come from Calendar, so DST days keep local 10:00.
    func timeline(scheduleID: String, from: Date, to: Date) async throws -> Timeline {
        try await begin("timeline")
        let schedule: Schedule = demoSchedule()
        guard scheduleID == schedule.id else { throw fail(404, "not_found") }
        guard to > from else { throw fail(422, "validation_failed") }
        var calendar: Calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = schedule.zone
        let clockParts: [String] = schedule.handoffTime.split(separator: ":").map { (part: Substring) -> String in String(part) }
        var parts: DateComponents = DateComponents()
        parts.hour = Int(clockParts.first ?? "0") ?? 0
        parts.minute = clockParts.count > 1 ? (Int(clockParts[1]) ?? 0) : 0
        parts.weekday = schedule.handoffDow % 7 + 1
        // Start of the shift that holds `now`: the last handover at or before now.
        let reference: Date = now()
        guard var shiftStart: Date = calendar.nextDate(after: reference.addingTimeInterval(-8 * 86_400), matching: parts, matchingPolicy: .nextTime) else {
            throw fail(500, "internal")
        }
        while let following: Date = calendar.nextDate(after: shiftStart, matching: parts, matchingPolicy: .nextTime), following <= reference {
            shiftStart = following
        }
        // Walk back so the window start is covered.
        var boundaries: [Date] = [shiftStart]
        var index: Int = 0
        while let first: Date = boundaries.first, first > from, index < 200 {
            guard let before: Date = calendar.date(byAdding: .weekOfYear, value: -1, to: first),
                  let aligned: Date = calendar.nextDate(after: before.addingTimeInterval(-1), matching: parts, matchingPolicy: .nextTime) else { break }
            boundaries.insert(aligned, at: 0)
            index += 1
        }
        index = 0
        while let last: Date = boundaries.last, last < to, index < 200 {
            guard let following: Date = calendar.nextDate(after: last, matching: parts, matchingPolicy: .nextTime) else { break }
            boundaries.append(following)
            index += 1
        }
        let currentIndex: Int = boundaries.firstIndex(of: shiftStart) ?? 0
        var layers: [LayerTimeline] = []
        for layer in schedule.layers {
            var segments: [TimelineSegment] = []
            for position in 0..<max(0, boundaries.count - 1) {
                let start: Date = boundaries[position]
                let end: Date = boundaries[position + 1]
                guard end > from, start < to, !layer.members.isEmpty else { continue }
                let shiftNumber: Int = position - currentIndex
                let member: String = layer.members[((shiftNumber % layer.members.count) + layer.members.count) % layer.members.count]
                segments.append(TimelineSegment(userID: member, nobody: nil, startsAt: max(start, from), endsAt: min(end, to), source: .layer))
            }
            layers.append(LayerTimeline(layerID: layer.id, kind: layer.kind, segments: segments))
        }
        return Timeline(layers: layers)
    }

    func members() async throws -> [OrgMember] {
        try await begin("members")
        return FakeDozorSource.demoOrgMembers
    }

    func createSwapRequest(scheduleID: String, toUserID: String, startsAt: Date, endsAt: Date, idempotencyKey: String) async throws -> SwapRequest {
        keys.append(idempotencyKey)
        try await begin("createSwapRequest")
        if let done: SwapRequest = swapReplies[idempotencyKey] { return done }
        guard scheduleID == FakeDozorSource.demoScheduleID else { throw fail(404, "not_found") }
        guard endsAt > startsAt, toUserID != FakeDozorSource.demoUserID,
              FakeDozorSource.demoOrgMembers.contains(where: { (member: OrgMember) -> Bool in member.userID == toUserID }) else { throw fail(422, "validation_failed") }
        let created: SwapRequest = SwapRequest(id: "swap-" + String(swapRequests.count + 1), scheduleID: scheduleID, fromUserID: FakeDozorSource.demoUserID, toUserID: toUserID, startsAt: startsAt, endsAt: endsAt, status: "pending")
        swapRequests.append(created)
        swapReplies[idempotencyKey] = created
        return created
    }

    // MARK: profile

    func me() async throws -> Me {
        try await begin("me")
        return meState
    }

    func updateMe(_ request: UpdateMeRequest) async throws -> Me {
        try await begin("updateMe")
        var next: Me = meState
        if let name: String = request.name {
            let trimmed: String = name.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, trimmed.count <= 120 else { throw fail(422, "validation_failed") }
            next.name = trimmed
        }
        if let zone: String = request.timezone {
            guard TimeZone(identifier: zone) != nil else { throw fail(422, "validation_failed") }
            next.timezone = zone
        }
        if let locale: String = request.locale {
            guard AppLocale(rawValue: locale) != nil else { throw fail(422, "validation_failed") }
            next.locale = locale
        }
        meState = next
        return next
    }

    func notificationRules() async throws -> UserRules {
        try await begin("notificationRules")
        return UserRules(rules: rulesState)
    }

    func saveNotificationRules(_ rules: UserRules) async throws -> UserRules {
        try await begin("saveNotificationRules")
        guard rules.rules.count <= 10, !rules.rules.contains(where: { (rule: UserRule) -> Bool in rule.steps.isEmpty }) else { throw fail(422, "validation_failed") }
        rulesState = rules.rules
        return rules
    }
}
