import Foundation

// Types mirror packages/contracts/src/oncall (schedules, timeline, swap requests) and orgs `Member`.

extension DozorDate {
    /// `Timestamp` for a request: UTC with an explicit "Z", whole seconds.
    static func format(_ date: Date) -> String {
        let formatter: ISO8601DateFormatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        return formatter.string(from: date)
    }
}

/// `LAYER_KINDS`. An unknown kind is treated as a secondary (backup) layer, never as the primary one.
enum LayerKind: String, Equatable, Sendable {
    case primary
    case secondary
}

extension LayerKind: Decodable {
    init(from decoder: Decoder) throws {
        let raw: String = try decoder.singleValueContainer().decode(String.self)
        self = LayerKind(rawValue: raw) ?? .secondary
    }
}

struct ScheduleLayer: Equatable, Identifiable, Sendable {
    var id: String
    var kind: LayerKind
    var rotationDays: Int
    /// User ids in rotation order.
    var members: [String]
    var offsetDays: Int
}

extension ScheduleLayer: Decodable {
    enum CodingKeys: String, CodingKey {
        case id, kind, members
        case rotationDays = "rotation_days"
        case offsetDays = "offset_days"
    }

    init(from decoder: Decoder) throws {
        let c: KeyedDecodingContainer<CodingKeys> = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            id: try c.decode(String.self, forKey: .id),
            kind: try c.decode(LayerKind.self, forKey: .kind),
            rotationDays: try c.decodeIfPresent(Int.self, forKey: .rotationDays) ?? 7,
            members: try c.decodeIfPresent([String].self, forKey: .members) ?? [],
            offsetDays: try c.decodeIfPresent(Int.self, forKey: .offsetDays) ?? 0
        )
    }
}

struct Schedule: Equatable, Identifiable, Sendable {
    var id: String
    var name: String
    var team: String?
    /// IANA zone the handover time is written in.
    var timezone: String
    /// `YYYY-MM-DD`, local date the rotation counts from (Q-32).
    var anchorDate: String
    /// ISO weekday of the handover: 1 = Monday ... 7 = Sunday (Q-32).
    var handoffDow: Int
    /// `HH:mm` in the schedule zone.
    var handoffTime: String
    var layers: [ScheduleLayer]

    var zone: TimeZone {
        return TimeZone(identifier: timezone) ?? TimeZone(identifier: "UTC") ?? TimeZone.current
    }
}

extension Schedule: Decodable {
    enum CodingKeys: String, CodingKey {
        case id, name, team, timezone, layers
        case anchorDate = "anchor_date"
        case handoffDow = "handoff_dow"
        case handoffTime = "handoff_time"
    }

    init(from decoder: Decoder) throws {
        let c: KeyedDecodingContainer<CodingKeys> = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            id: try c.decode(String.self, forKey: .id),
            name: try c.decode(String.self, forKey: .name),
            team: try c.decodeIfPresent(String.self, forKey: .team),
            timezone: try c.decode(String.self, forKey: .timezone),
            anchorDate: try c.decodeIfPresent(String.self, forKey: .anchorDate) ?? "",
            handoffDow: try c.decodeIfPresent(Int.self, forKey: .handoffDow) ?? 1,
            handoffTime: try c.decodeIfPresent(String.self, forKey: .handoffTime) ?? "00:00",
            layers: try c.decodeIfPresent([ScheduleLayer].self, forKey: .layers) ?? []
        )
    }
}

/// `SEGMENT_SOURCES`. Unknown values read as the layer rotation.
enum SegmentSource: String, Equatable, Sendable {
    case overridden = "override"
    case layer
}

extension SegmentSource: Decodable {
    init(from decoder: Decoder) throws {
        let raw: String = try decoder.singleValueContainer().decode(String.self)
        self = SegmentSource(rawValue: raw) ?? .layer
    }
}

struct TimelineSegment: Equatable, Sendable {
    /// Nil when nobody is on call; `nobody` then says why (kept as a string: new reasons must not break decoding).
    var userID: String?
    var nobody: String?
    var startsAt: Date
    var endsAt: Date
    var source: SegmentSource

    func contains(_ moment: Date) -> Bool {
        return startsAt <= moment && moment < endsAt
    }
}

extension TimelineSegment: Decodable {
    enum CodingKeys: String, CodingKey {
        case nobody, source
        case userID = "user_id"
        case startsAt = "starts_at"
        case endsAt = "ends_at"
    }

    init(from decoder: Decoder) throws {
        let c: KeyedDecodingContainer<CodingKeys> = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            userID: try c.decodeIfPresent(String.self, forKey: .userID),
            nobody: try c.decodeIfPresent(String.self, forKey: .nobody),
            startsAt: try c.decodeTimestamp(forKey: .startsAt),
            endsAt: try c.decodeTimestamp(forKey: .endsAt),
            source: try c.decodeIfPresent(SegmentSource.self, forKey: .source) ?? .layer
        )
    }
}

struct LayerTimeline: Equatable, Sendable {
    var layerID: String
    var kind: LayerKind
    var segments: [TimelineSegment]
}

extension LayerTimeline: Decodable {
    enum CodingKeys: String, CodingKey {
        case kind, segments
        case layerID = "layer_id"
    }

    init(from decoder: Decoder) throws {
        let c: KeyedDecodingContainer<CodingKeys> = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            layerID: try c.decode(String.self, forKey: .layerID),
            kind: try c.decode(LayerKind.self, forKey: .kind),
            segments: try c.decodeIfPresent([TimelineSegment].self, forKey: .segments) ?? []
        )
    }
}

struct Timeline: Equatable, Sendable {
    var layers: [LayerTimeline]
}

extension Timeline: Decodable {
    enum CodingKeys: String, CodingKey {
        case layers
    }

    init(from decoder: Decoder) throws {
        let c: KeyedDecodingContainer<CodingKeys> = try decoder.container(keyedBy: CodingKeys.self)
        self.init(layers: try c.decodeIfPresent([LayerTimeline].self, forKey: .layers) ?? [])
    }
}

/// `Member` of `GET /orgs/{org}/members` (what the on-call screens need: a name for a user id).
struct OrgMember: Equatable, Identifiable, Sendable {
    var userID: String
    var email: String
    var name: String?

    var id: String { return userID }

    var displayName: String {
        if let name: String = name, !name.trimmingCharacters(in: .whitespaces).isEmpty { return name }
        return email
    }

    /// Two letters for the round avatar ("МЛ").
    var initials: String {
        return OrgMember.initials(of: displayName)
    }

    static func initials(of text: String) -> String {
        let words: [Substring] = text.split(whereSeparator: { (ch: Character) -> Bool in ch == " " || ch == "." || ch == "@" || ch == "-" || ch == "_" })
        let letters: [String] = words.prefix(2).compactMap { (word: Substring) -> String? in
            guard let first: Character = word.first else { return nil }
            return String(first).uppercased()
        }
        return letters.joined()
    }
}

extension OrgMember: Decodable {
    enum CodingKeys: String, CodingKey {
        case email, name
        case userID = "user_id"
    }

    init(from decoder: Decoder) throws {
        let c: KeyedDecodingContainer<CodingKeys> = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            userID: try c.decode(String.self, forKey: .userID),
            email: try c.decodeIfPresent(String.self, forKey: .email) ?? "",
            name: try c.decodeIfPresent(String.self, forKey: .name)
        )
    }
}

/// `SwapRequest`. `status` stays a string.
struct SwapRequest: Equatable, Identifiable, Sendable {
    var id: String
    var scheduleID: String
    var fromUserID: String
    var toUserID: String
    var startsAt: Date
    var endsAt: Date
    var status: String
}

extension SwapRequest: Decodable {
    enum CodingKeys: String, CodingKey {
        case id, status
        case scheduleID = "schedule_id"
        case fromUserID = "from_user_id"
        case toUserID = "to_user_id"
        case startsAt = "starts_at"
        case endsAt = "ends_at"
    }

    init(from decoder: Decoder) throws {
        let c: KeyedDecodingContainer<CodingKeys> = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            id: try c.decode(String.self, forKey: .id),
            scheduleID: try c.decodeIfPresent(String.self, forKey: .scheduleID) ?? "",
            fromUserID: try c.decodeIfPresent(String.self, forKey: .fromUserID) ?? "",
            toUserID: try c.decode(String.self, forKey: .toUserID),
            startsAt: try c.decodeTimestamp(forKey: .startsAt),
            endsAt: try c.decodeTimestamp(forKey: .endsAt),
            status: try c.decodeIfPresent(String.self, forKey: .status) ?? "pending"
        )
    }
}

struct SwapRequestInput: Encodable, Equatable {
    let toUserID: String
    let startsAt: String
    let endsAt: String

    enum CodingKeys: String, CodingKey {
        case toUserID = "to_user_id"
        case startsAt = "starts_at"
        case endsAt = "ends_at"
    }
}
