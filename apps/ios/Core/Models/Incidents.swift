import Foundation

// Types mirror packages/contracts/src/incidents/index.ts (+ common severity, status, action source).
// Explicit CodingKeys everywhere, extra server fields are ignored, unknown enum values fall back instead of failing:
// a released app must keep working when the server adds a value.

enum Severity: String, Equatable, Sendable {
    case warning
    case critical
}

extension Severity: Decodable {
    init(from decoder: Decoder) throws {
        let raw: String = try decoder.singleValueContainer().decode(String.self)
        self = Severity(rawValue: raw) ?? .warning
    }
}

enum IncidentStatus: String, Equatable, Sendable {
    case triggered
    case acknowledged
    case resolved
}

extension IncidentStatus: Decodable {
    init(from decoder: Decoder) throws {
        let raw: String = try decoder.singleValueContainer().decode(String.self)
        // An unknown status is shown as still open, never as resolved.
        self = IncidentStatus(rawValue: raw) ?? .triggered
    }
}

/// `ACTION_SOURCES` in contracts: where an action came from.
enum ActionSource: String, Sendable {
    case web
    case ios
    case android
    case telegram
}

// MARK: JSON value (`JsonPayload`)

/// Free-form payload of an incident event. Only read, never sent.
enum JSONValue: Equatable, Sendable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    var stringValue: String? {
        if case .string(let value) = self { return value }
        return nil
    }

    subscript(key: String) -> JSONValue? {
        if case .object(let dict) = self { return dict[key] }
        return nil
    }
}

extension JSONValue: Decodable {
    init(from decoder: Decoder) throws {
        let container: SingleValueDecodingContainer = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let value: Bool = try? container.decode(Bool.self) {
            self = .bool(value)
        } else if let value: Double = try? container.decode(Double.self) {
            self = .number(value)
        } else if let value: String = try? container.decode(String.self) {
            self = .string(value)
        } else if let value: [JSONValue] = try? container.decode([JSONValue].self) {
            self = .array(value)
        } else if let value: [String: JSONValue] = try? container.decode([String: JSONValue].self) {
            self = .object(value)
        } else {
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "unsupported JSON value")
        }
    }
}

// MARK: timestamps

/// `Timestamp` in contracts: ISO 8601 with an explicit offset and up to 9 fraction digits.
enum DozorDate {
    /// Cuts or pads the fraction to exactly 3 digits: the system parser is only dependable for milliseconds.
    static func normalize(_ text: String) -> String {
        guard let dot: String.Index = text.firstIndex(of: ".") else { return text }
        var end: String.Index = text.index(after: dot)
        while end < text.endIndex, text[end].isASCII, text[end].isNumber {
            end = text.index(after: end)
        }
        var digits: String = String(text[text.index(after: dot)..<end])
        if digits.isEmpty { return String(text[text.startIndex..<dot]) + String(text[end...]) }
        if digits.count > 3 {
            digits = String(digits.prefix(3))
        } else {
            while digits.count < 3 { digits += "0" }
        }
        return String(text[text.startIndex..<dot]) + "." + digits + String(text[end...])
    }

    static func parse(_ text: String) -> Date? {
        let formatter: ISO8601DateFormatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date: Date = formatter.date(from: normalize(text)) { return date }
        formatter.formatOptions = [.withInternetDateTime]
        return formatter.date(from: normalize(text))
    }
}

extension KeyedDecodingContainer {
    func decodeTimestamp(forKey key: Key) throws -> Date {
        let text: String = try decode(String.self, forKey: key)
        guard let date: Date = DozorDate.parse(text) else {
            throw DecodingError.dataCorruptedError(forKey: key, in: self, debugDescription: "invalid timestamp")
        }
        return date
    }

    func decodeTimestampIfPresent(forKey key: Key) throws -> Date? {
        guard contains(key), try !decodeNil(forKey: key) else { return nil }
        return try decodeTimestamp(forKey: key)
    }
}

// MARK: incident

struct Incident: Equatable, Identifiable, Sendable {
    var id: String
    /// `147` for INC-147.
    var number: Int
    var envID: String
    var rootCheckID: String?
    var rootServiceID: String?
    var severity: Severity
    var status: IncidentStatus
    var title: String
    var startedAt: Date
    var ackedAt: Date?
    var ackedBy: String?
    var resolvedAt: Date?
    var escalated: Bool
    var lastNotifiedAt: Date?
    var policyID: String?
    /// When the incident goes to the next level if nobody acknowledges it; drives the countdown.
    var escalateAt: Date?
    /// Policy level the incident has reached (0 before the first escalation). Sent back as `expect_level` by the escalate call.
    var escalationLevel: Int = 0
    /// Opened by hand (the `opened` event has `data.manual`), not by a failing check.
    var manual: Bool = false
    /// A postmortem exists for the incident.
    var hasPostmortem: Bool = false

    var displayNumber: String { return "INC-" + String(number) }
    var isOpen: Bool { return status != .resolved }
}

extension Incident: Decodable {
    enum CodingKeys: String, CodingKey {
        case id, number, severity, status, title, escalated
        case envID = "env_id"
        case rootCheckID = "root_check_id"
        case rootServiceID = "root_service_id"
        case startedAt = "started_at"
        case ackedAt = "acked_at"
        case ackedBy = "acked_by"
        case resolvedAt = "resolved_at"
        case lastNotifiedAt = "last_notified_at"
        case policyID = "policy_id"
        case escalateAt = "escalate_at"
        case escalationLevel = "escalation_level"
        case manual
        case hasPostmortem = "has_postmortem"
    }

    init(from decoder: Decoder) throws {
        let c: KeyedDecodingContainer<CodingKeys> = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            id: try c.decode(String.self, forKey: .id),
            number: try c.decode(Int.self, forKey: .number),
            envID: try c.decode(String.self, forKey: .envID),
            rootCheckID: try c.decodeIfPresent(String.self, forKey: .rootCheckID),
            rootServiceID: try c.decodeIfPresent(String.self, forKey: .rootServiceID),
            severity: try c.decode(Severity.self, forKey: .severity),
            status: try c.decode(IncidentStatus.self, forKey: .status),
            title: try c.decode(String.self, forKey: .title),
            startedAt: try c.decodeTimestamp(forKey: .startedAt),
            ackedAt: try c.decodeTimestampIfPresent(forKey: .ackedAt),
            ackedBy: try c.decodeIfPresent(String.self, forKey: .ackedBy),
            resolvedAt: try c.decodeTimestampIfPresent(forKey: .resolvedAt),
            escalated: try c.decode(Bool.self, forKey: .escalated),
            lastNotifiedAt: try c.decodeTimestampIfPresent(forKey: .lastNotifiedAt),
            policyID: try c.decodeIfPresent(String.self, forKey: .policyID),
            escalateAt: try c.decodeTimestampIfPresent(forKey: .escalateAt),
            // Additive fields: an older server (or a cached payload) may not send them.
            escalationLevel: try c.decodeIfPresent(Int.self, forKey: .escalationLevel) ?? 0,
            manual: try c.decodeIfPresent(Bool.self, forKey: .manual) ?? false,
            hasPostmortem: try c.decodeIfPresent(Bool.self, forKey: .hasPostmortem) ?? false
        )
    }
}

/// `type` stays a string: a new event type from the server must not break the timeline.
struct IncidentEvent: Equatable, Identifiable, Sendable {
    var id: String
    var at: Date
    var type: String
    var actorID: String?
    var data: JSONValue

    /// Event types the app has a title for (INCIDENT_EVENT_TYPES in contracts).
    static let knownTypes: Set<String> = ["opened", "notified", "acked", "escalated", "note", "status_page", "resolved", "grouped"]

    /// Text of a note event (`data.text`), if any.
    var noteText: String? {
        return data["text"]?.stringValue
    }
}

extension IncidentEvent: Decodable {
    enum CodingKeys: String, CodingKey {
        case id, at, type, data
        case actorID = "actor_id"
    }

    init(from decoder: Decoder) throws {
        let c: KeyedDecodingContainer<CodingKeys> = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            id: try c.decode(String.self, forKey: .id),
            at: try c.decodeTimestamp(forKey: .at),
            type: try c.decode(String.self, forKey: .type),
            actorID: try c.decodeIfPresent(String.self, forKey: .actorID),
            data: try c.decodeIfPresent(JSONValue.self, forKey: .data) ?? .null
        )
    }
}

struct IncidentAlert: Equatable, Sendable {
    var checkID: String
    var firstAt: Date
    var lastAt: Date
    var count: Int
}

extension IncidentAlert: Decodable {
    enum CodingKeys: String, CodingKey {
        case count
        case checkID = "check_id"
        case firstAt = "first_at"
        case lastAt = "last_at"
    }

    init(from decoder: Decoder) throws {
        let c: KeyedDecodingContainer<CodingKeys> = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            checkID: try c.decode(String.self, forKey: .checkID),
            firstAt: try c.decodeTimestamp(forKey: .firstAt),
            lastAt: try c.decodeTimestamp(forKey: .lastAt),
            count: try c.decode(Int.self, forKey: .count)
        )
    }
}

/// Incident with a page of events (oldest first) and its grouped alerts.
struct IncidentDetail: Equatable, Sendable {
    var incident: Incident
    var events: [IncidentEvent]
    var eventsNextCursor: String?
    var alerts: [IncidentAlert]
}

extension IncidentDetail: Decodable {
    enum CodingKeys: String, CodingKey {
        case events, alerts
        case eventsNextCursor = "events_next_cursor"
    }

    init(from decoder: Decoder) throws {
        let c: KeyedDecodingContainer<CodingKeys> = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            incident: try Incident(from: decoder),
            events: try c.decodeIfPresent([IncidentEvent].self, forKey: .events) ?? [],
            eventsNextCursor: try c.decodeIfPresent(String.self, forKey: .eventsNextCursor),
            alerts: try c.decodeIfPresent([IncidentAlert].self, forKey: .alerts) ?? []
        )
    }
}

/// `Page(Incident)`: `{items, next_cursor}`.
struct IncidentPage: Equatable, Sendable {
    var items: [Incident]
    var nextCursor: String?
}

extension IncidentPage: Decodable {
    enum CodingKeys: String, CodingKey {
        case items
        case nextCursor = "next_cursor"
    }

    init(from decoder: Decoder) throws {
        let c: KeyedDecodingContainer<CodingKeys> = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            items: try c.decode([Incident].self, forKey: .items),
            nextCursor: try c.decodeIfPresent(String.self, forKey: .nextCursor)
        )
    }
}

// MARK: request bodies

struct AckRequest: Encodable {
    let source: String
}

struct SnoozeRequest: Encodable {
    let minutes: Int
}

struct NoteRequest: Encodable {
    let text: String
}

/// Body of `POST /incidents/{id}/escalate`: `expect_level` is the level the client saw. If the level has moved on the server
/// answers 200 with the current incident and pages nobody (T-232).
struct EscalateRequest: Encodable {
    let expectLevel: Int

    enum CodingKeys: String, CodingKey {
        case expectLevel = "expect_level"
    }
}

enum IncidentLimits {
    /// `MAX_SNOOZE_MINUTES` and the note length in contracts.
    static let maxSnoozeMinutes: Int = 1440
    static let maxNoteLength: Int = 4000
    static let pageLimit: Int = 50
    /// `MAX_PAGE_LIMIT` of the contracts: counting open incidents uses the biggest pages.
    static let countPageLimit: Int = 200
}
