import Foundation

/// One continuous stretch of one person on call (adjacent segments of the same person and source are joined).
struct OnCallSlot: Equatable, Sendable {
    var userID: String
    var startsAt: Date
    var endsAt: Date
    var source: SegmentSource
}

/// Who is on call at one moment. `primary` and `backup` come from different layers and are never merged (Q-40).
struct OnCallNow: Equatable, Sendable {
    var primary: OnCallSlot?
    var backup: OnCallSlot?
    /// Why the primary layer has nobody (`NOBODY_REASONS`), when it has nobody and the server said why. Shown even when a backup exists.
    var nobodyReason: String?

    /// Nobody on call: by Q-40 the alert goes to the company admins.
    var isNobody: Bool { return primary == nil && backup == nil }
}

/// A calendar day of the schedule zone with the slots that touch it, clipped to the day.
struct DayRotation: Equatable, Sendable {
    var dayStart: Date
    var dayEnd: Date
    var slots: [OnCallSlot]
}

/// Pure on-call logic over a server timeline. The server decides who is on call (overrides, vacations, rotation: Q-32, Q-40);
/// the app only reads the resulting segments, so a vacation or a DST change never shifts anything here.
enum OnCallLogic {
    static func primaryLayer(of timeline: Timeline) -> LayerTimeline? {
        return timeline.layers.first(where: { (layer: LayerTimeline) -> Bool in layer.kind == .primary }) ?? timeline.layers.first
    }

    /// Segments with a person, sorted, adjacent same-person same-source ones joined. Gaps ("nobody") are dropped.
    static func slots(of layer: LayerTimeline) -> [OnCallSlot] {
        let sorted: [TimelineSegment] = layer.segments.sorted(by: { (a: TimelineSegment, b: TimelineSegment) -> Bool in a.startsAt < b.startsAt })
        var result: [OnCallSlot] = []
        for segment in sorted {
            guard let user: String = segment.userID, segment.endsAt > segment.startsAt else { continue }
            if let last: OnCallSlot = result.last, last.userID == user, last.source == segment.source, last.endsAt >= segment.startsAt {
                result[result.count - 1].endsAt = max(last.endsAt, segment.endsAt)
            } else {
                result.append(OnCallSlot(userID: user, startsAt: segment.startsAt, endsAt: segment.endsAt, source: segment.source))
            }
        }
        return result
    }

    static func now(timeline: Timeline, at moment: Date) -> OnCallNow {
        var result: OnCallNow = OnCallNow(primary: nil, backup: nil, nobodyReason: nil)
        let primary: LayerTimeline? = primaryLayer(of: timeline)
        if let layer: LayerTimeline = primary {
            result.primary = slots(of: layer).first(where: { (slot: OnCallSlot) -> Bool in slot.startsAt <= moment && moment < slot.endsAt })
            if result.primary == nil {
                // A reason is shown only when the server gave one for this moment: a moment outside the loaded window says nothing.
                let gap: TimelineSegment? = layer.segments.first(where: { (segment: TimelineSegment) -> Bool in segment.contains(moment) })
                result.nobodyReason = layer.segments.isEmpty ? "no_layer" : gap?.nobody
            }
        } else {
            result.nobodyReason = "no_layer"
        }
        for layer in timeline.layers where layer.layerID != primary?.layerID {
            if let slot: OnCallSlot = slots(of: layer).first(where: { (slot: OnCallSlot) -> Bool in slot.startsAt <= moment && moment < slot.endsAt }) {
                // A person is never in both layers at once (Q-40); if the data says otherwise the primary line wins.
                if slot.userID != result.primary?.userID {
                    result.backup = slot
                    break
                }
            }
        }
        return result
    }

    /// The shift of `userID` that is running now or starts next (primary layer first, then the others).
    static func nextShift(for userID: String, timeline: Timeline, after moment: Date) -> OnCallSlot? {
        var best: OnCallSlot? = nil
        let ordered: [LayerTimeline] = timeline.layers.sorted(by: { (a: LayerTimeline, b: LayerTimeline) -> Bool in
            return (a.kind == .primary ? 0 : 1) < (b.kind == .primary ? 0 : 1)
        })
        for layer in ordered {
            for slot in slots(of: layer) where slot.userID == userID && slot.endsAt > moment {
                if best == nil || slot.startsAt < (best?.startsAt ?? Date.distantFuture) { best = slot }
            }
            if best != nil { break }
        }
        return best
    }

    /// `count` calendar days of the schedule zone from the day that contains `start`. A day is 23 or 25 hours long on a DST change:
    /// day edges come from Calendar, never from adding 86400 seconds.
    static func days(from start: Date, count: Int, zone: TimeZone, slots: [OnCallSlot]) -> [DayRotation] {
        var calendar: Calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = zone
        let first: Date = calendar.startOfDay(for: start)
        var result: [DayRotation] = []
        for offset in 0..<max(0, count) {
            guard let dayStart: Date = calendar.date(byAdding: .day, value: offset, to: first),
                  let dayEnd: Date = calendar.date(byAdding: .day, value: offset + 1, to: first) else { continue }
            let touching: [OnCallSlot] = slots.compactMap { (slot: OnCallSlot) -> OnCallSlot? in
                guard slot.startsAt < dayEnd, slot.endsAt > dayStart else { return nil }
                var clipped: OnCallSlot = slot
                clipped.startsAt = max(slot.startsAt, dayStart)
                clipped.endsAt = min(slot.endsAt, dayEnd)
                return clipped
            }
            result.append(DayRotation(dayStart: dayStart, dayEnd: dayEnd, slots: touching))
        }
        return result
    }

    /// Range the screens ask the timeline for: from the start of today (schedule zone) to the end of day `days` ahead.
    static func window(now moment: Date, zone: TimeZone, days: Int) -> (from: Date, to: Date) {
        var calendar: Calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = zone
        let from: Date = calendar.startOfDay(for: moment)
        let to: Date = calendar.date(byAdding: .day, value: max(1, days), to: from) ?? from.addingTimeInterval(Double(days) * 86_400)
        return (from, to)
    }
}

/// Time text of the on-call screens. Everything is shown in the schedule zone and, when it differs, in the viewer's zone.
enum OnCallFormat {
    static var locale: Locale {
        return Locale(identifier: L10n.string("locale.id"))
    }

    static func formatter(_ template: String, zone: TimeZone, locale: Locale? = nil) -> DateFormatter {
        let formatter: DateFormatter = DateFormatter()
        formatter.locale = locale ?? OnCallFormat.locale
        formatter.timeZone = zone
        formatter.setLocalizedDateFormatFromTemplate(template)
        return formatter
    }

    /// "Пт 10:00"
    static func weekdayTime(_ date: Date, zone: TimeZone, locale: Locale? = nil) -> String {
        return formatter("EEE HH:mm", zone: zone, locale: locale).string(from: date)
    }

    /// "Пт 10:00 → Пн 10:00"
    static func range(_ start: Date, _ end: Date, zone: TimeZone, locale: Locale? = nil) -> String {
        return weekdayTime(start, zone: zone, locale: locale) + " \u{2192} " + weekdayTime(end, zone: zone, locale: locale)
    }

    /// "UTC+03:00", "UTC-05:30", "UTC" at the given moment (the offset of a zone depends on the date).
    static func offsetLabel(zone: TimeZone, at date: Date) -> String {
        let seconds: Int = zone.secondsFromGMT(for: date)
        if seconds == 0 { return "UTC" }
        let sign: String = seconds < 0 ? "-" : "+"
        let absolute: Int = abs(seconds)
        return String(format: "UTC%@%02ld:%02ld", sign, absolute / 3600, (absolute % 3600) / 60)
    }

    /// The same range in the viewer's zone, or nil when it reads the same there (equal offsets at both ends).
    static func viewerRange(_ start: Date, _ end: Date, scheduleZone: TimeZone, viewerZone: TimeZone, locale: Locale? = nil) -> String? {
        if scheduleZone.secondsFromGMT(for: start) == viewerZone.secondsFromGMT(for: start),
           scheduleZone.secondsFromGMT(for: end) == viewerZone.secondsFromGMT(for: end) {
            return nil
        }
        return range(start, end, zone: viewerZone, locale: locale)
    }

    /// "UTC+03:00", or "UTC-05:00 \u{2192} UTC-04:00" when the zone changes its offset between the two moments (a DST change inside the range).
    static func offsetSpan(zone: TimeZone, start: Date, end: Date) -> String {
        let first: String = offsetLabel(zone: zone, at: start)
        let last: String = offsetLabel(zone: zone, at: end)
        return first == last ? first : first + " \u{2192} " + last
    }

    /// "Пн 7" style day caption in the schedule zone.
    static func dayCaption(_ date: Date, zone: TimeZone, locale: Locale? = nil) -> String {
        return formatter("EEE d", zone: zone, locale: locale).string(from: date)
    }

    /// "через 2 дн" until `date`, or "сейчас" when it is not in the future.
    static func countdown(to date: Date, now: Date) -> String {
        let seconds: TimeInterval = date.timeIntervalSince(now)
        if seconds <= 0 { return L10n.string("oncall.now") }
        return L10n.format("oncall.in", IncidentFormat.shortDuration(seconds: seconds))
    }
}

/// Validation of the swap form (M6): pure so tests can check it without a screen.
enum SwapValidation: Equatable {
    case ok
    case endBeforeStart
    case inThePast
    case tooLong
    case outsideShift
    case nobodyChosen

    static let maxDays: Int = 31

    /// `own` are the viewer's own shifts: only a slice inside one of them can be handed over.
    static func check(start: Date, end: Date, now: Date, chosen: String?, own: [OnCallSlot]) -> SwapValidation {
        if end <= start { return .endBeforeStart }
        if end <= now { return .inThePast }
        if end.timeIntervalSince(start) > Double(maxDays) * 86_400 { return .tooLong }
        if !own.contains(where: { (slot: OnCallSlot) -> Bool in slot.startsAt <= start && end <= slot.endsAt }) { return .outsideShift }
        if chosen == nil { return .nobodyChosen }
        return .ok
    }

    /// Localization key of the message, nil when valid.
    var messageKey: String? {
        switch self {
        case .ok: return nil
        case .endBeforeStart: return "swap.error.order"
        case .inThePast: return "swap.error.past"
        case .tooLong: return "swap.error.long"
        case .outsideShift: return "swap.error.shift"
        case .nobodyChosen: return "swap.error.nobody"
        }
    }
}

/// Switches on/off of M5 over the personal rules (`PUT /me/notification-rules` replaces the whole list).
enum NotificationToggles {
    static let critical: String = "critical"
    static let warning: String = "warning"
    /// Quiet hours of the mockup ("00-08, кроме Critical").
    static let quietFrom: String = "00:00"
    static let quietTo: String = "08:00"

    static func defaultRule(severity: String) -> UserRule {
        return UserRule(severity: severity, steps: [NotificationStep(channel: "push", delaySeconds: 0)], quietHours: nil, onlyOnShift: false)
    }

    static func isOn(severity: String, in rules: [UserRule]) -> Bool {
        return rules.contains(where: { (rule: UserRule) -> Bool in rule.severity == severity })
    }

    /// Turning a severity on again restores the steps it had before (when known) and takes over the current "only on shift"
    /// and quiet hours of the other rules (never quiet hours for Critical).
    static func setSeverity(_ severity: String, on: Bool, in rules: [UserRule], restoring: UserRule? = nil) -> [UserRule] {
        if on {
            if isOn(severity: severity, in: rules) { return rules }
            var rule: UserRule = defaultRule(severity: severity)
            if let old: UserRule = restoring, !old.steps.isEmpty { rule.steps = old.steps }
            rule.onlyOnShift = rules.isEmpty ? (restoring?.onlyOnShift ?? false) : onlyOnShift(in: rules)
            if severity != critical {
                rule.quietHours = rules.first(where: { (other: UserRule) -> Bool in other.severity != critical && other.quietHours != nil })?.quietHours ?? restoring?.quietHours
            }
            return rules + [rule]
        }
        return rules.filter { (rule: UserRule) -> Bool in rule.severity != severity }
    }

    /// True when at least one rule is not Critical: only then do quiet hours have anything to apply to.
    static func quietHoursApplicable(in rules: [UserRule]) -> Bool {
        return rules.contains(where: { (rule: UserRule) -> Bool in rule.severity != critical })
    }

    static func onlyOnShift(in rules: [UserRule]) -> Bool {
        return !rules.isEmpty && rules.allSatisfy { (rule: UserRule) -> Bool in rule.onlyOnShift }
    }

    static func setOnlyOnShift(_ on: Bool, in rules: [UserRule]) -> [UserRule] {
        return rules.map { (rule: UserRule) -> UserRule in
            var copy: UserRule = rule
            copy.onlyOnShift = on
            return copy
        }
    }

    /// Quiet hours apply to everything except Critical.
    static func quietHoursOn(in rules: [UserRule]) -> Bool {
        let quiet: [UserRule] = rules.filter { (rule: UserRule) -> Bool in rule.severity != critical }
        return !quiet.isEmpty && quiet.allSatisfy { (rule: UserRule) -> Bool in rule.quietHours != nil }
    }

    static func setQuietHours(_ on: Bool, timezone: String, in rules: [UserRule]) -> [UserRule] {
        return rules.map { (rule: UserRule) -> UserRule in
            guard rule.severity != critical else { return rule }
            var copy: UserRule = rule
            copy.quietHours = on ? QuietHours(from: quietFrom, to: quietTo, timezone: timezone) : nil
            return copy
        }
    }
}
