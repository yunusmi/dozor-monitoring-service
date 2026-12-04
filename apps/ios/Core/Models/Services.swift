import Foundation

// Types mirror packages/contracts/src/services, environments, checks (subset) and maintenance (request only).
// Explicit CodingKeys, extra server fields ignored, unknown enum values fall back instead of failing.

/// `SERVICE_STATES` in contracts. An unknown state reads as "no data": never as healthy.
enum ServiceState: String, Equatable, Sendable {
    case ok
    case warning
    case critical
    case noData = "no_data"
    case maintenance
}

extension ServiceState: Decodable {
    init(from decoder: Decoder) throws {
        let raw: String = try decoder.singleValueContainer().decode(String.self)
        self = ServiceState(rawValue: raw) ?? .noData
    }
}

/// `Environment` of contracts/environments (the part the app reads).
struct DozorEnvironment: Equatable, Identifiable, Sendable {
    var id: String
    var name: String
    var key: String
    var oncallEnabled: Bool
}

extension DozorEnvironment: Decodable {
    enum CodingKeys: String, CodingKey {
        case id, name, key
        case oncallEnabled = "oncall_enabled"
    }

    init(from decoder: Decoder) throws {
        let c: KeyedDecodingContainer<CodingKeys> = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            id: try c.decode(String.self, forKey: .id),
            name: try c.decode(String.self, forKey: .name),
            key: try c.decodeIfPresent(String.self, forKey: .key) ?? "",
            oncallEnabled: try c.decodeIfPresent(Bool.self, forKey: .oncallEnabled) ?? false
        )
    }
}

struct ServiceEnvLink: Equatable, Sendable {
    var envID: String
    var baseURL: String?
    var enabled: Bool
}

extension ServiceEnvLink: Decodable {
    enum CodingKeys: String, CodingKey {
        case enabled
        case envID = "env_id"
        case baseURL = "base_url"
    }

    init(from decoder: Decoder) throws {
        let c: KeyedDecodingContainer<CodingKeys> = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            envID: try c.decode(String.self, forKey: .envID),
            baseURL: try c.decodeIfPresent(String.self, forKey: .baseURL),
            enabled: try c.decodeIfPresent(Bool.self, forKey: .enabled) ?? true
        )
    }
}

/// `Service`. `type` stays a string (a new service type must not break the list).
struct Service: Equatable, Identifiable, Sendable {
    var id: String
    var name: String
    var type: String
    var ownerTeam: String?
    var envs: [ServiceEnvLink]
}

extension Service: Decodable {
    enum CodingKeys: String, CodingKey {
        case id, name, type, envs
        case ownerTeam = "owner_team"
    }

    init(from decoder: Decoder) throws {
        let c: KeyedDecodingContainer<CodingKeys> = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            id: try c.decode(String.self, forKey: .id),
            name: try c.decode(String.self, forKey: .name),
            type: try c.decodeIfPresent(String.self, forKey: .type) ?? "http",
            ownerTeam: try c.decodeIfPresent(String.self, forKey: .ownerTeam),
            envs: try c.decodeIfPresent([ServiceEnvLink].self, forKey: .envs) ?? []
        )
    }
}

struct ServicePage: Equatable, Sendable {
    var items: [Service]
    var nextCursor: String?
}

extension ServicePage: Decodable {
    enum CodingKeys: String, CodingKey {
        case items
        case nextCursor = "next_cursor"
    }

    init(from decoder: Decoder) throws {
        let c: KeyedDecodingContainer<CodingKeys> = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            items: try c.decode([Service].self, forKey: .items),
            nextCursor: try c.decodeIfPresent(String.self, forKey: .nextCursor)
        )
    }
}

/// Node of `GET /services/graph`: the only place the contract exposes a service state.
struct ServiceGraphNode: Equatable, Sendable {
    var id: String
    var state: ServiceState?
}

extension ServiceGraphNode: Decodable {
    enum CodingKeys: String, CodingKey {
        case id, state
    }

    init(from decoder: Decoder) throws {
        let c: KeyedDecodingContainer<CodingKeys> = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            id: try c.decode(String.self, forKey: .id),
            state: try c.decodeIfPresent(ServiceState.self, forKey: .state)
        )
    }
}

struct ServiceGraphDTO: Equatable, Sendable {
    var nodes: [ServiceGraphNode]
}

extension ServiceGraphDTO: Decodable {
    enum CodingKeys: String, CodingKey {
        case nodes
    }

    init(from decoder: Decoder) throws {
        let c: KeyedDecodingContainer<CodingKeys> = try decoder.container(keyedBy: CodingKeys.self)
        self.init(nodes: try c.decodeIfPresent([ServiceGraphNode].self, forKey: .nodes) ?? [])
    }
}

/// Subset of a stored check (`GET /services/{id}/checks`): kind, severity, interval and a readable target out of `config`.
struct CheckSummary: Equatable, Identifiable, Sendable {
    var id: String
    var kind: String
    var severity: Severity
    var intervalSeconds: Int
    /// "GET /health", a host or a URL: whatever the config of the kind names. Nil when it names nothing.
    var target: String?
}

extension CheckSummary: Decodable {
    enum CodingKeys: String, CodingKey {
        case id, kind, severity, config
        case intervalSeconds = "interval_s"
    }

    init(from decoder: Decoder) throws {
        let c: KeyedDecodingContainer<CodingKeys> = try decoder.container(keyedBy: CodingKeys.self)
        let config: JSONValue = try c.decodeIfPresent(JSONValue.self, forKey: .config) ?? .null
        self.init(
            id: try c.decode(String.self, forKey: .id),
            kind: try c.decode(String.self, forKey: .kind),
            severity: try c.decodeIfPresent(Severity.self, forKey: .severity) ?? .warning,
            intervalSeconds: try c.decodeIfPresent(Int.self, forKey: .intervalSeconds) ?? 0,
            target: CheckSummary.target(from: config)
        )
    }

    static func target(from config: JSONValue) -> String? {
        let place: String? = config["url"]?.stringValue ?? config["host"]?.stringValue ?? config["domain"]?.stringValue ?? config["path"]?.stringValue
        guard let place: String = place, !place.isEmpty else { return nil }
        if let method: String = config["method"]?.stringValue, !method.isEmpty { return method + " " + place }
        return place
    }
}

/// `POST /maintenance` body: a silence of one service is a maintenance window that suppresses alerts.
struct MaintenanceRequest: Encodable, Equatable {
    let title: String
    let startsAt: String
    let endsAt: String
    let serviceIDs: [String]
    let message: String
    let suppressAlerts: Bool

    enum CodingKeys: String, CodingKey {
        case title, message
        case startsAt = "starts_at"
        case endsAt = "ends_at"
        case serviceIDs = "service_ids"
        case suppressAlerts = "suppress_alerts"
    }
}

/// What one silence action sends, frozen when the action starts: a retry with the same Idempotency-Key must carry the same body.
struct SilencePlan: Equatable, Sendable {
    var startsAt: Date
    var endsAt: Date
    var title: String

    static func make(now: Date, minutes: Int, title: String) -> SilencePlan {
        return SilencePlan(startsAt: now, endsAt: now.addingTimeInterval(Double(minutes) * 60), title: title)
    }
}
