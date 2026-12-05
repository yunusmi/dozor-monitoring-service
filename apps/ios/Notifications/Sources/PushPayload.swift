import Foundation

/// An incident push as the app reads it: the `dozor` block (contracts/push `PushData`) plus what it needs of `aps`.
///
/// On the wire every `PushData` value is a string (FCM data carries strings only and APNs gets the same block). Numbers are
/// also accepted as numbers, unknown keys are ignored and missing optional keys are nil, so a server change that only adds
/// something never breaks a released app.
struct IncidentPush: Equatable, Sendable {
    /// `aps.interruption-level`.
    enum Interruption: String, Equatable, Sendable {
        case critical
        case timeSensitive = "time-sensitive"
        case active
        case passive
    }

    /// Lower-case uuid of the incident (the API compares the path id in lower case).
    let incidentID: String
    /// `147` for INC-147.
    let number: Int
    let severity: Severity
    let title: String
    let envID: String?
    /// When the incident escalates next (drives the Live Activity countdown). Nil when no level is pending.
    let escalateAt: Date?
    /// One-time `dz_ack_` token: acts on this incident, for this person, once, within 30 minutes. Nil for a recovery or a
    /// resolved incident (nothing to press), and nil when the value does not look like a token.
    let actionToken: String?
    /// `escalation_level` at the time of the push, sent back as `expect_level` by Escalate. NOT in the PushData contract yet:
    /// read when a server sends it, otherwise the escalation goes without the level guard.
    let escalationLevel: Int?
    /// `event` of the delivery (FCM has it; APNs may add it later). Informational only.
    let event: String?
    let interruption: Interruption?
    let category: String?

    var displayNumber: String { return "INC-" + String(number) }
    /// The push offers the Ack / Escalate / Snooze actions.
    var isActionable: Bool { return actionToken != nil }
}

/// Pure parsing of `UNNotificationContent.userInfo` (also of a JSON payload decoded with JSONSerialization).
enum PushPayloadParser {
    static let blockKey: String = "dozor"
    static let tokenPrefix: String = "dz_ack_"
    /// The API takes a bearer of at most 256 characters (apps/api push authenticator).
    static let maxTokenLength: Int = 256
    /// contracts/push: `title: text(300)`.
    static let maxTitleLength: Int = 300

    static func parse(_ userInfo: [AnyHashable: Any]) -> IncidentPush? {
        guard let block: [String: Any] = dictionary(userInfo[blockKey]) else { return nil }
        guard let rawID: String = block["incident_id"] as? String, let incidentID: String = uuid(rawID) else { return nil }
        guard let number: Int = positiveInt(block["number"], maxDigits: 10) else { return nil }
        let severity: Severity = (block["severity"] as? String).flatMap { (raw: String) -> Severity? in Severity(rawValue: raw) } ?? .warning
        let title: String = String(((block["title"] as? String) ?? "").prefix(maxTitleLength))
        let envID: String? = (block["env_id"] as? String).flatMap { (raw: String) -> String? in uuid(raw) }
        let escalateAt: Date? = (block["escalate_at"] as? String).flatMap { (raw: String) -> Date? in DozorDate.parse(raw) }
        let token: String? = (block["action_token"] as? String).flatMap { (raw: String) -> String? in actionToken(raw) }
        let level: Int? = nonNegativeInt(block["escalation_level"])
        let event: String? = (block["event"] as? String).map { (raw: String) -> String in String(raw.prefix(64)) }

        let aps: [String: Any]? = dictionary(userInfo["aps"])
        let interruption: IncidentPush.Interruption? = (aps?["interruption-level"] as? String).flatMap { (raw: String) -> IncidentPush.Interruption? in
            IncidentPush.Interruption(rawValue: raw)
        }
        let category: String? = aps?["category"] as? String
        return IncidentPush(
            incidentID: incidentID,
            number: number,
            severity: severity,
            title: title,
            envID: envID,
            escalateAt: escalateAt,
            actionToken: token,
            escalationLevel: level,
            event: event,
            interruption: interruption,
            category: category
        )
    }

    /// The token only if it can safely go into an Authorization header: the `dz_ack_` prefix, printable ASCII without spaces
    /// (no header injection), at most 256 characters. Anything else is dropped and the action falls back to the session.
    static func actionToken(_ raw: String) -> String? {
        guard raw.hasPrefix(tokenPrefix), raw.count > tokenPrefix.count, raw.utf8.count <= maxTokenLength else { return nil }
        for byte: UInt8 in raw.utf8 where byte < 0x21 || byte > 0x7E { return nil }
        return raw
    }

    static func uuid(_ raw: String) -> String? {
        guard let parsed: UUID = UUID(uuidString: raw) else { return nil }
        return parsed.uuidString.lowercased()
    }

    private static func dictionary(_ value: Any?) -> [String: Any]? {
        if let dict: [String: Any] = value as? [String: Any] { return dict }
        if let dict: [AnyHashable: Any] = value as? [AnyHashable: Any] {
            var out: [String: Any] = [:]
            for (key, item) in dict {
                if let name: String = key as? String { out[name] = item }
            }
            return out
        }
        return nil
    }

    /// `"147"` or `147`: 1 to `maxDigits` digits, no sign, no leading zero (contracts: `^[1-9]\d{0,9}$`).
    private static func positiveInt(_ value: Any?, maxDigits: Int) -> Int? {
        if let text: String = value as? String {
            guard !text.isEmpty, text.count <= maxDigits, text.first != "0" else { return nil }
            guard text.allSatisfy({ (ch: Character) -> Bool in ch.isASCII && ch.isNumber }) else { return nil }
            return Int(text)
        }
        if let number: NSNumber = value as? NSNumber, !isBoolean(number) {
            let int: Int = number.intValue
            guard int > 0, Double(int) == number.doubleValue else { return nil }
            return int
        }
        return nil
    }

    /// A JSON `true` is an NSNumber too; `is Bool` would also match the numbers 0 and 1, so the CF type decides.
    private static func isBoolean(_ number: NSNumber) -> Bool {
        return CFGetTypeID(number) == CFBooleanGetTypeID()
    }

    private static func nonNegativeInt(_ value: Any?) -> Int? {
        if let text: String = value as? String {
            guard !text.isEmpty, text.count <= 6, text.allSatisfy({ (ch: Character) -> Bool in ch.isASCII && ch.isNumber }) else { return nil }
            return Int(text)
        }
        if let number: NSNumber = value as? NSNumber, !isBoolean(number) {
            let int: Int = number.intValue
            guard int >= 0, int < 1_000_000, Double(int) == number.doubleValue else { return nil }
            return int
        }
        return nil
    }
}
