import Foundation

// What the home-screen widgets (M10) show. Plain data, no secrets and no tokens: counts, service names, one incident title, a time.
// The app writes it after a successful load (WidgetSnapshotStore); the widget extension only reads it and never calls the API.
// Compiled into the app, the widget extension and the extras tests: no UIKit, no app types here.

enum WidgetHealth: String, Codable, Equatable, Sendable {
    case ok
    case degraded
    case down
}

struct WidgetServiceRow: Codable, Equatable, Sendable {
    var name: String
    var health: WidgetHealth
    /// Short value already formatted by the app in the user's language ("503", "SSL 9 дн", "18 мс"); nil shows nothing.
    var detail: String?
}

/// Services of one environment (the one the services screen shows).
struct WidgetServicesData: Codable, Equatable, Sendable {
    /// "PadelApp": shown before the environment name; nil shows the environment only.
    var projectName: String?
    var envName: String
    var ok: Int
    var total: Int
    /// Services in any order; the widget shows the worst few. The writer keeps at most `maxRows`.
    var rows: [WidgetServiceRow]
    /// When the app loaded this from the server.
    var updatedAt: Date

    static let maxRows: Int = 16
}

/// The incident the tile names: the worst untaken one, else the newest open one.
struct WidgetTopIncident: Codable, Equatable, Sendable {
    var number: Int
    var title: String
    var critical: Bool
    var untaken: Bool
    var startedAt: Date
}

struct WidgetIncidentsData: Codable, Equatable, Sendable {
    var openCount: Int
    /// Open incidents nobody has taken yet.
    var untakenCount: Int
    /// Nil when nothing is open.
    var top: WidgetTopIncident?
    var updatedAt: Date
}

/// The signed-in person's on-call state, across all schedules that list them.
struct WidgetOnCallData: Codable, Equatable, Sendable {
    /// True while the person is on call now; then `at` is the end of the shift.
    var onCallNow: Bool
    /// End of the current shift (on call) or start of the next one (not on call). Nil: no shift in the loaded range.
    var at: Date?
    /// IANA zone of the schedule the shift belongs to.
    var timeZone: String
    var updatedAt: Date
}

/// Everything the widgets read. Any part can be missing; a part that cannot be decoded counts as missing.
struct WidgetSnapshot: Equatable, Sendable {
    /// Hashed owner of the data; nil when signed out.
    var owner: String?
    var services: WidgetServicesData?
    var incidents: WidgetIncidentsData?
    var onCall: WidgetOnCallData?

    var isSignedIn: Bool {
        guard let value: String = owner else { return false }
        return !value.isEmpty
    }

    static let empty: WidgetSnapshot = WidgetSnapshot(owner: nil, services: nil, incidents: nil, onCall: nil)
}

/// One open incident as the app hands it to `WidgetLogic.incidentsData` (the app maps its own `Incident` to this).
struct WidgetIncidentCandidate: Equatable, Sendable {
    var number: Int
    var title: String
    var critical: Bool
    /// Status is still "triggered" (queued acks already applied).
    var untaken: Bool
    var startedAt: Date
}
