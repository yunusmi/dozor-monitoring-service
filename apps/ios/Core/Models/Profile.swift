import Foundation

// Types mirror packages/contracts/src/me (profile and personal notification rules).

/// `Me` of `GET /me`.
struct Me: Equatable, Sendable {
    var id: String
    var email: String
    var name: String?
    var locale: String
    var timezone: String
    var mfaEnabled: Bool
}

extension Me: Decodable {
    enum CodingKeys: String, CodingKey {
        case id, email, name, locale, timezone
        case mfaEnabled = "mfa_enabled"
    }

    init(from decoder: Decoder) throws {
        let c: KeyedDecodingContainer<CodingKeys> = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            id: try c.decode(String.self, forKey: .id),
            email: try c.decode(String.self, forKey: .email),
            name: try c.decodeIfPresent(String.self, forKey: .name),
            locale: try c.decodeIfPresent(String.self, forKey: .locale) ?? "ru",
            timezone: try c.decodeIfPresent(String.self, forKey: .timezone) ?? "UTC",
            mfaEnabled: try c.decodeIfPresent(Bool.self, forKey: .mfaEnabled) ?? false
        )
    }

    var sessionUser: SessionUser {
        return SessionUser(id: id, email: email, name: name, locale: locale, timezone: timezone)
    }
}

/// `PATCH /me`: nil fields are omitted, so only what changed is sent.
struct UpdateMeRequest: Encodable, Equatable {
    var name: String?
    var timezone: String?
    var locale: String?
}

/// `LOCALES` in contracts.
enum AppLocale: String, CaseIterable, Sendable {
    case ru
    case en
}

struct NotificationStep: Equatable, Sendable {
    var channel: String
    var delaySeconds: Int
}

extension NotificationStep: Codable {
    enum CodingKeys: String, CodingKey {
        case channel
        case delaySeconds = "delay_s"
    }
}

struct QuietHours: Equatable, Sendable {
    var from: String
    var to: String
    var timezone: String?
}

extension QuietHours: Codable {
    enum CodingKeys: String, CodingKey {
        case from, to, timezone
    }

    init(from decoder: Decoder) throws {
        let c: KeyedDecodingContainer<CodingKeys> = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            from: try c.decode(String.self, forKey: .from),
            to: try c.decode(String.self, forKey: .to),
            timezone: try c.decodeIfPresent(String.self, forKey: .timezone)
        )
    }

    func encode(to encoder: Encoder) throws {
        var c: KeyedEncodingContainer<CodingKeys> = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(from, forKey: .from)
        try c.encode(to, forKey: .to)
        try c.encodeIfPresent(timezone, forKey: .timezone)
    }
}

/// One personal notification rule (`UserRule`). `severity` stays a string so a rule of a new severity is written back unchanged.
struct UserRule: Equatable, Sendable {
    var severity: String
    var steps: [NotificationStep]
    var quietHours: QuietHours?
    var onlyOnShift: Bool
    /// True when the server sent the rule without `steps`: such a rule must not be written back as an empty list.
    var stepsMissing: Bool = false

    var isWritable: Bool { return !stepsMissing && !steps.isEmpty }
}

extension UserRule: Codable {
    enum CodingKeys: String, CodingKey {
        case severity, steps
        case quietHours = "quiet_hours"
        case onlyOnShift = "only_on_shift"
    }

    init(from decoder: Decoder) throws {
        let c: KeyedDecodingContainer<CodingKeys> = try decoder.container(keyedBy: CodingKeys.self)
        let decodedSteps: [NotificationStep]? = try c.decodeIfPresent([NotificationStep].self, forKey: .steps)
        self.init(
            severity: try c.decode(String.self, forKey: .severity),
            steps: decodedSteps ?? [],
            quietHours: try c.decodeIfPresent(QuietHours.self, forKey: .quietHours),
            onlyOnShift: try c.decodeIfPresent(Bool.self, forKey: .onlyOnShift) ?? false,
            stepsMissing: decodedSteps == nil
        )
    }

    /// `quiet_hours` is sent as an explicit null when absent: the contract field is nullable, not optional.
    func encode(to encoder: Encoder) throws {
        var c: KeyedEncodingContainer<CodingKeys> = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(severity, forKey: .severity)
        try c.encode(steps, forKey: .steps)
        try c.encode(quietHours, forKey: .quietHours)
        try c.encode(onlyOnShift, forKey: .onlyOnShift)
    }
}

struct UserRules: Equatable, Sendable {
    var rules: [UserRule]
}

extension UserRules: Codable {
    enum CodingKeys: String, CodingKey {
        case rules
    }

    init(from decoder: Decoder) throws {
        let c: KeyedDecodingContainer<CodingKeys> = try decoder.container(keyedBy: CodingKeys.self)
        self.init(rules: try c.decodeIfPresent([UserRule].self, forKey: .rules) ?? [])
    }
}
