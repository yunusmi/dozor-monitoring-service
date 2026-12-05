import Foundation

/// What the activity shows. Pure: the caller passes `now`.
enum IncidentActivityPhase: Equatable {
    /// Nobody has taken it; it escalates at `until`.
    case counting(until: Date)
    /// `escalate_at` has passed: the next level is being paged.
    case escalating
    /// Open, not taken, no escalation pending (last level or no policy).
    case waiting
    /// Taken by someone.
    case taken
    case resolved
}

/// What to do with the activity of one incident.
enum IncidentActivityDecision: Equatable {
    case none
    case start(IncidentActivityAttributes.ContentState)
    case update(IncidentActivityAttributes.ContentState)
    /// End it with this final state (`immediately`: a resolved incident leaves at once, a taken one stays a moment as "taken").
    case end(IncidentActivityAttributes.ContentState, immediately: Bool)
}

enum IncidentActivityLogic {
    /// At most this many incident activities at a time; starting another ends the oldest (iOS has its own limit too).
    static let maxActivities: Int = 3
    /// A taken incident stays on the lock screen this long, so the person sees that "Беру" went through.
    static let takenLinger: TimeInterval = 120

    static func phase(_ state: IncidentActivityAttributes.ContentState, now: Date) -> IncidentActivityPhase {
        switch state.status {
        case "resolved":
            return .resolved
        case "acknowledged":
            return .taken
        default:
            // An unknown status reads as still open (like Incident decoding), never as resolved.
            guard let at: Date = state.escalateDate else { return .waiting }
            return at > now ? .counting(until: at) : .escalating
        }
    }

    /// Only an incident nobody has taken gets an activity: critical always, a warning only while an escalation is pending.
    static func shouldStart(_ state: IncidentActivityAttributes.ContentState, critical: Bool, now: Date) -> Bool {
        switch phase(state, now: now) {
        case .counting: return true
        case .waiting, .escalating: return critical
        case .taken, .resolved: return false
        }
    }

    /// `existing` is the state of a running activity of the incident (nil when there is none). `mayStart` is false where
    /// iOS does not allow a start (the app is not in the foreground) or the source must never start one (a list refresh).
    static func decide(existing: IncidentActivityAttributes.ContentState?, incoming: IncidentActivityAttributes.ContentState, critical: Bool, mayStart: Bool, now: Date) -> IncidentActivityDecision {
        switch phase(incoming, now: now) {
        case .resolved:
            return existing == nil ? .none : .end(incoming, immediately: true)
        case .taken:
            return existing == nil ? .none : .end(incoming, immediately: false)
        case .counting, .escalating, .waiting:
            guard let current: IncidentActivityAttributes.ContentState = existing else {
                return mayStart && shouldStart(incoming, critical: critical, now: now) ? .start(incoming) : .none
            }
            return current == incoming ? .none : .update(incoming)
        }
    }

    /// The system marks the activity stale when the countdown ends, so the view can say "escalating" without an update.
    static func staleDate(_ state: IncidentActivityAttributes.ContentState, now: Date) -> Date? {
        if case .counting(let until) = phase(state, now: now) { return until }
        return nil
    }

    /// At most this many incidents are fetched when the app becomes active.
    static let maxFetches: Int = 3

    /// Running activities whose incident is not in the loaded list (ids in lower case), in start order, at most `maxFetches`.
    static func idsToFetch(running: [String], loaded: Set<String>) -> [String] {
        var out: [String] = []
        for id: String in running where !loaded.contains(id) && !out.contains(id) {
            out.append(id)
            if out.count == maxFetches { break }
        }
        return out
    }

    /// Ids of running activities to end so that one more fits: the oldest first. `running` is in start order.
    static func overflow(running: [String], adding: String) -> [String] {
        let others: [String] = running.filter { (id: String) -> Bool in id != adding }
        let excess: Int = others.count + 1 - maxActivities
        return excess > 0 ? Array(others.prefix(excess)) : []
    }
}
