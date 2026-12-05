import Foundation

// What the iPhone app and the watch app (M11) say to each other over WatchConnectivity. The watch never holds a token and never
// calls the API: the phone sends a small list of open incidents (application context), the watch asks the phone to take one.
// Compiled into the app, the watch app and the extras tests: Foundation only.

enum WatchIncidentState: String, Encodable, Equatable, Sendable {
    case triggered
    case acknowledged
    case resolved
}

extension WatchIncidentState: Decodable {
    init(from decoder: Decoder) throws {
        let raw: String = try decoder.singleValueContainer().decode(String.self)
        // An unknown state is shown as still open, never as resolved.
        self = WatchIncidentState(rawValue: raw) ?? .triggered
    }
}

struct WatchIncident: Codable, Equatable, Identifiable, Sendable {
    var id: String
    var number: Int
    var title: String
    var critical: Bool
    var state: WatchIncidentState
    /// Acknowledged by the signed-in person.
    var ownedByMe: Bool
    var escalated: Bool
    /// An action on it waits in the phone's offline queue.
    var queued: Bool
    var startedAt: Date
    var escalateAt: Date?
    // Optional so a watch app and a phone app of different versions still read each other's context.
    /// Policy level the incident has reached; the escalate call sends it back as `expect_level`.
    var escalationLevel: Int? = nil
    var manual: Bool? = nil
    var hasPostmortem: Bool? = nil

    var displayNumber: String { return "INC-" + String(number) }
}

struct WatchContext: Codable, Equatable, Sendable {
    var signedIn: Bool
    /// Open incidents only, most urgent first, at most `maxIncidents`.
    var incidents: [WatchIncident]
    /// All open incidents the phone knows of (can be more than the list).
    var openCount: Int
    /// When the phone loaded the data from the server.
    var updatedAt: Date
    /// True right after a sign-in (or an account switch) until the first load of this account: the watch shows
    /// "open Dozor on iPhone" instead of the previous account's incidents or a false "all quiet".
    /// Optional so an older watch app still reads the context (it then shows an empty list).
    var awaitingFirstLoad: Bool? = nil

    static let maxIncidents: Int = 8

    static func signedOut(at date: Date) -> WatchContext {
        return WatchContext(signedIn: false, incidents: [], openCount: 0, updatedAt: date)
    }

    /// Signed in, nothing of this account loaded yet. Sent on every owner change, before the phone accepts commands.
    static func awaiting(at date: Date) -> WatchContext {
        return WatchContext(signedIn: true, incidents: [], openCount: 0, updatedAt: date, awaitingFirstLoad: true)
    }
}

enum WatchCommandKind: String, Codable, Equatable, Sendable {
    case ack
}

struct WatchCommand: Codable, Equatable, Sendable {
    var kind: WatchCommandKind
    var incidentID: String
}

enum WatchOutcome: String, Encodable, Equatable, Sendable {
    /// The server took the action.
    case done
    /// No connection on the phone: the action waits in its offline queue.
    case queued
    /// The server refused it (for example the incident was already taken or resolved).
    case failed
    /// The phone app is signed out.
    case signedOut
    /// The phone app cannot act right now (not running in the foreground since launch, no incidents screen yet).
    case unavailable
}

extension WatchOutcome: Decodable {
    init(from decoder: Decoder) throws {
        let raw: String = try decoder.singleValueContainer().decode(String.self)
        self = WatchOutcome(rawValue: raw) ?? .failed
    }
}

struct WatchReply: Codable, Equatable, Sendable {
    var outcome: WatchOutcome
}

/// Dictionaries for WCSession: one JSON blob per key (Data is a property-list type).
enum WatchCodec {
    static let contextKey: String = "dozor.context.v1"
    static let commandKey: String = "dozor.command.v1"
    static let replyKey: String = "dozor.reply.v1"

    static func message<T: Encodable>(_ value: T, key: String) -> [String: Any] {
        let encoder: JSONEncoder = JSONEncoder()
        encoder.dateEncodingStrategy = .secondsSince1970
        guard let data: Data = try? encoder.encode(value) else { return [:] }
        return [key: data]
    }

    /// Nil when the key is missing or the value cannot be read (a newer or damaged payload).
    static func decode<T: Decodable>(_ type: T.Type, from message: [String: Any], key: String) -> T? {
        guard let data: Data = message[key] as? Data else { return nil }
        let decoder: JSONDecoder = JSONDecoder()
        decoder.dateDecodingStrategy = .secondsSince1970
        return try? decoder.decode(type, from: data)
    }
}

/// How a watch card reads (M11).
enum WatchCardMode: Equatable, Sendable {
    /// Nobody has taken it: "КРИТИЧНО", title, "Беру".
    case alert
    /// The signed-in person leads it: "INC-147", "Вы ведёте", "Открыть на iPhone".
    case owned
    /// Somebody else took it.
    case taken
}

struct WatchCard: Equatable, Identifiable, Sendable {
    let incident: WatchIncident
    let mode: WatchCardMode

    var id: String { return incident.id }
}

/// What the watch root shows.
enum WatchScreen: Equatable, Sendable {
    /// Nothing from the phone yet, or the phone has not loaded the current account yet.
    case notSynced
    case signedOut
    /// Signed in, nothing open.
    case calm
    case cards([WatchCard])
}

/// Pure rules of the watch screens. Order: untaken critical, untaken warning, mine, taken by others; newest first inside a group.
enum WatchLogic {
    private static func rank(_ incident: WatchIncident) -> Int {
        switch incident.state {
        case .triggered: return incident.critical ? 0 : 1
        case .acknowledged: return incident.ownedByMe ? 2 : 3
        case .resolved: return 4
        }
    }

    static func sorted(_ incidents: [WatchIncident]) -> [WatchIncident] {
        return incidents.sorted { (a: WatchIncident, b: WatchIncident) -> Bool in
            let ra: Int = rank(a)
            let rb: Int = rank(b)
            if ra != rb { return ra < rb }
            if a.startedAt != b.startedAt { return a.startedAt > b.startedAt }
            return a.number > b.number
        }
    }

    /// What the phone sends: open incidents, most urgent first, capped.
    static func context(incidents: [WatchIncident], updatedAt: Date) -> WatchContext {
        let open: [WatchIncident] = incidents.filter { (item: WatchIncident) -> Bool in item.state != .resolved }
        let list: [WatchIncident] = Array(sorted(open).prefix(WatchContext.maxIncidents))
        return WatchContext(signedIn: true, incidents: list, openCount: open.count, updatedAt: updatedAt)
    }

    static func screen(_ context: WatchContext?, localAcks: Set<String>) -> WatchScreen {
        guard let context: WatchContext = context else { return .notSynced }
        if !context.signedIn { return .signedOut }
        if context.awaitingFirstLoad == true { return .notSynced }
        let list: [WatchCard] = cards(context, localAcks: localAcks)
        return list.isEmpty ? .calm : .cards(list)
    }

    /// Phone side: may the watch take this incident? Nil = go ahead. The id must be one of the CURRENT account's incidents
    /// as the phone shows them (queued actions applied) and still untaken: a command from a stale watch screen (another
    /// account, an incident taken meanwhile) is refused instead of acting on the wrong thing.
    /// `queuedAcks`: incidents whose ack of THIS phone waits in the offline queue. Such an incident reads as taken by the person only
    /// through that queued ack: a repeated "Беру" is answered `.queued` (it is on its way), not `.failed`.
    static func ackRefusal(incidentID: String, current: [WatchIncident], queuedAcks: Set<String> = []) -> WatchOutcome? {
        guard let incident: WatchIncident = current.first(where: { (item: WatchIncident) -> Bool in item.id == incidentID }) else {
            return .unavailable
        }
        if incident.state == .acknowledged && incident.ownedByMe && queuedAcks.contains(incidentID) { return .queued }
        return incident.state == .triggered ? nil : .failed
    }

    /// Cards to show. `localAcks` are incidents taken from this watch that the next context has not confirmed yet.
    static func cards(_ context: WatchContext?, localAcks: Set<String>) -> [WatchCard] {
        guard let context: WatchContext = context, context.signedIn else { return [] }
        var items: [WatchIncident] = []
        for incident in context.incidents where incident.state != .resolved {
            var copy: WatchIncident = incident
            if copy.state == .triggered && localAcks.contains(copy.id) {
                copy.state = .acknowledged
                copy.ownedByMe = true
                copy.escalateAt = nil
            }
            items.append(copy)
        }
        return sorted(items).map { (item: WatchIncident) -> WatchCard in
            let mode: WatchCardMode
            switch item.state {
            case .triggered: mode = .alert
            case .acknowledged: mode = item.ownedByMe ? .owned : .taken
            case .resolved: mode = .taken
            }
            return WatchCard(incident: item, mode: mode)
        }
    }

    /// Local acks still waiting for the phone to confirm: dropped once the context shows the incident taken, resolved or gone.
    static func pendingAcks(_ acks: Set<String>, after context: WatchContext) -> Set<String> {
        var kept: Set<String> = []
        for id in acks {
            if let incident: WatchIncident = context.incidents.first(where: { (item: WatchIncident) -> Bool in item.id == id }), incident.state == .triggered {
                kept.insert(id)
            }
        }
        return kept
    }

    /// Untaken critical incidents in `new` that were not untaken critical in `old`: the watch taps the wrist for these.
    static func newCritical(old: WatchContext?, new: WatchContext) -> [String] {
        func hot(_ context: WatchContext?) -> [String] {
            guard let context: WatchContext = context, context.signedIn else { return [] }
            return context.incidents
                .filter { (item: WatchIncident) -> Bool in item.critical && item.state == .triggered }
                .map { (item: WatchIncident) -> String in item.id }
        }
        let before: Set<String> = Set(hot(old))
        return hot(new).filter { (id: String) -> Bool in !before.contains(id) }
    }
}
