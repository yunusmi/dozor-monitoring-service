import Foundation
import CoreGraphics

/// Source of "now". Screens and view models take one, so tests can freeze time.
struct DozorClock: Sendable {
    let now: @Sendable () -> Date

    static let system: DozorClock = DozorClock(now: { Date() })

    static func fixed(_ date: Date) -> DozorClock {
        return DozorClock(now: { date })
    }
}

/// Test clock that can be moved forward. Reads and writes are locked.
final class ManualClock: @unchecked Sendable {
    private let lock: NSLock = NSLock()
    private var current: Date

    init(_ start: Date) {
        self.current = start
    }

    func advance(by seconds: TimeInterval) {
        lock.lock(); defer { lock.unlock() }
        current = current.addingTimeInterval(seconds)
    }

    var clock: DozorClock {
        return DozorClock(now: { [self] in
            self.lock.lock(); defer { self.lock.unlock() }
            return self.current
        })
    }
}

// MARK: escalation countdown

/// "If nobody takes it in 4:32, the alert goes to the next level" (B1). Pure: the caller passes `now`.
enum EscalationCountdown: Equatable {
    /// No escalation timer (acknowledged, resolved, or the policy has no next level).
    case none
    case counting(seconds: Int)
    /// `escalate_at` is in the past and the server has not escalated yet.
    case due

    static func state(for incident: Incident, now: Date) -> EscalationCountdown {
        guard incident.status == .triggered, let at: Date = incident.escalateAt else { return .none }
        let remaining: TimeInterval = at.timeIntervalSince(now)
        if remaining <= 0 { return .due }
        // Rounded up: the display reads 0:01 until the moment it is over.
        return .counting(seconds: Int(remaining.rounded(.up)))
    }

    /// "m:ss" (minutes are not capped: 75 minutes read as "75:00").
    static func clockText(seconds: Int) -> String {
        let safe: Int = max(0, seconds)
        return String(format: "%ld:%02ld", safe / 60, safe % 60)
    }
}

// MARK: slide to confirm

/// State of the 64 px "Беру" slider. Pure geometry: the view feeds the drag translation in, reads the knob offset out.
struct SlideToConfirmState: Equatable {
    /// Share of the travel that confirms when the finger is released.
    static let threshold: CGFloat = 0.85

    /// Distance the knob can move (track width minus knob and padding). Zero until the view has measured itself.
    private(set) var travel: CGFloat
    private(set) var offset: CGFloat = 0
    private(set) var isConfirmed: Bool = false

    init(travel: CGFloat = 0) {
        self.travel = max(0, travel)
    }

    var progress: CGFloat {
        guard travel > 0 else { return 0 }
        return min(1, max(0, offset / travel))
    }

    mutating func setTravel(_ value: CGFloat) {
        travel = max(0, value)
        offset = min(offset, travel)
    }

    /// Follows the finger; clamped to the track. Ignored after the confirmation.
    mutating func drag(translation: CGFloat) {
        guard !isConfirmed, travel > 0 else { return }
        offset = min(travel, max(0, translation))
    }

    /// Finger lifted. Returns true exactly once, when the release is past the threshold; otherwise the knob returns to the start.
    @discardableResult
    mutating func release() -> Bool {
        guard !isConfirmed, travel > 0 else { return false }
        if progress >= SlideToConfirmState.threshold {
            offset = travel
            isConfirmed = true
            return true
        }
        offset = 0
        return false
    }

    /// Back to the start (the action failed and can be tried again).
    mutating func reset() {
        offset = 0
        isConfirmed = false
    }
}

// MARK: local view of an incident with queued actions applied

extension Incident {
    /// What the incident looks like once the queued (not yet sent) actions are applied. The server stays the source of truth:
    /// a refresh that succeeds replaces this.
    func applying(_ queued: [QueuedAction], userID: String) -> Incident {
        var copy: Incident = self
        for action in queued where action.incidentID == id {
            switch action.kind {
            case .ack:
                if copy.status == .triggered {
                    copy.status = .acknowledged
                    copy.ackedAt = action.createdAt
                    copy.ackedBy = userID
                    copy.escalateAt = nil
                }
            case .escalate:
                if copy.status != .resolved {
                    copy.escalated = true
                    copy.escalationLevel += 1
                }
            case .resolve:
                copy.status = .resolved
                copy.resolvedAt = action.createdAt
                copy.escalateAt = nil
            case .note:
                break
            }
        }
        return copy
    }
}

// MARK: formatting

enum IncidentFormat {
    /// "14 мин", "9 ч", "3 дн" from a number of seconds; under a minute reads "<1 мин".
    static func shortDuration(seconds: TimeInterval) -> String {
        let total: Int = max(0, Int(seconds))
        if total < 60 { return L10n.string("time.lessThanMinute") }
        if total < 3600 { return L10n.format("time.minutes", total / 60) }
        if total < 86_400 { return L10n.format("time.hours", total / 3600) }
        return L10n.format("time.days", total / 86_400)
    }

    /// "03:12" in the given time zone.
    static func clockTime(_ date: Date, timeZone: TimeZone) -> String {
        let formatter: DateFormatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = timeZone
        formatter.dateFormat = "HH:mm"
        return formatter.string(from: date)
    }

    /// Timezone of the profile (IANA name), falling back to the device zone.
    static func timeZone(named name: String) -> TimeZone {
        return TimeZone(identifier: name) ?? TimeZone.current
    }
}
