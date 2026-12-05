import ActivityKit
import Foundation

// Shared by the app (starts, updates and ends the activity) and the DozorLiveActivity extension (draws it).
//
// Snake-case keys and Unix seconds on purpose: a future server push for the activity (APNs push type `liveactivity`,
// `content-state` / `attributes`) is decoded by ActivityKit with a plain JSONDecoder, whose Date reads seconds since 2001.

/// One open incident on the lock screen and in the Dynamic Island (M9): the number, the title and the escalation countdown.
struct IncidentActivityAttributes: ActivityAttributes {
    struct ContentState: Codable, Hashable {
        /// `triggered`, `acknowledged` or `resolved`. A string: an unknown value from a newer server must still decode.
        var status: String
        /// When the incident escalates next, Unix seconds. Nil when no level is pending.
        var escalateAt: Double?
        /// The level reached so far, if known.
        var escalationLevel: Int?

        enum CodingKeys: String, CodingKey {
            case status
            case escalateAt = "escalate_at"
            case escalationLevel = "escalation_level"
        }

        var escalateDate: Date? {
            return escalateAt.map { (seconds: Double) -> Date in Date(timeIntervalSince1970: seconds) }
        }
    }

    var incidentID: String
    var number: Int
    var title: String
    var critical: Bool

    enum CodingKeys: String, CodingKey {
        case title, critical, number
        case incidentID = "incident_id"
    }

    var displayNumber: String { return "INC-" + String(number) }

    /// `dozor://incidents/<id>`: a tap on the activity opens the incident (DeepLinkParser).
    var url: URL? {
        return URL(string: "dozor://incidents/" + incidentID)
    }
}
