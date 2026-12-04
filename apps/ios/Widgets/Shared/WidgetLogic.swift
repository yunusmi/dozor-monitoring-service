import Foundation

/// A time span rounded for a widget line. `soon` is under a minute.
struct WidgetSpan: Equatable, Sendable {
    enum Unit: Equatable, Sendable {
        case soon
        case minutes
        case hours
        case days
    }

    let unit: Unit
    let value: Int
}

/// What the on-call tile says, decided from the stored data and the clock at render time.
enum WidgetOnCallState: Equatable, Sendable {
    /// On call now, until the date.
    case now(until: Date)
    /// Not on call; the next shift starts at the date.
    case next(at: Date)
    /// The schedules were read and hold no shift of this person in the loaded range.
    case noShift
    /// No data yet, or what is stored is out of date (the shift it names is over).
    case stale
}

/// Pure rules of the widgets. Every function takes `now`, so tests can freeze time.
enum WidgetLogic {
    /// Rows the status widget has room for.
    static let visibleRows: Int = 3
    /// After this the status widget says how old its data is.
    static let staleAfter: TimeInterval = 10 * 60

    /// A time AHEAD, rounded the way the mockup reads it: "через 2 дня", "через 5 часов", "через 40 минут", never "через 0".
    /// Minutes are rounded up, hours and days to the nearest.
    static func ahead(seconds: TimeInterval) -> WidgetSpan {
        if seconds < 60 { return WidgetSpan(unit: .soon, value: 0) }
        if seconds < 90 * 60 { return WidgetSpan(unit: .minutes, value: Int((seconds / 60).rounded(.up))) }
        if seconds < 36 * 3600 { return WidgetSpan(unit: .hours, value: Int((seconds / 3600).rounded(.toNearestOrAwayFromZero))) }
        return WidgetSpan(unit: .days, value: Int((seconds / 86_400).rounded(.toNearestOrAwayFromZero)))
    }

    /// An age ("14 мин", "9 ч", "3 дн"): whole units, rounded down, like the incident list.
    static func age(seconds: TimeInterval) -> WidgetSpan {
        let total: Int = max(0, Int(seconds))
        if total < 60 { return WidgetSpan(unit: .soon, value: 0) }
        if total < 3600 { return WidgetSpan(unit: .minutes, value: total / 60) }
        if total < 86_400 { return WidgetSpan(unit: .hours, value: total / 3600) }
        return WidgetSpan(unit: .days, value: total / 86_400)
    }

    static func onCallState(_ data: WidgetOnCallData?, now: Date) -> WidgetOnCallState {
        guard let data: WidgetOnCallData = data else { return .stale }
        guard let at: Date = data.at else { return .noShift }
        if at <= now { return .stale }
        return data.onCallNow ? .now(until: at) : .next(at: at)
    }

    /// Counts and the incident the tile names: the worst untaken one (critical first, then the newest), else the newest open one.
    static func incidentsData(open: [WidgetIncidentCandidate], updatedAt: Date) -> WidgetIncidentsData {
        let newestFirst: [WidgetIncidentCandidate] = open.sorted { (a: WidgetIncidentCandidate, b: WidgetIncidentCandidate) -> Bool in
            if a.startedAt != b.startedAt { return a.startedAt > b.startedAt }
            return a.number > b.number
        }
        let untaken: [WidgetIncidentCandidate] = newestFirst.filter { (item: WidgetIncidentCandidate) -> Bool in item.untaken }
        let pick: WidgetIncidentCandidate? = untaken.first(where: { (item: WidgetIncidentCandidate) -> Bool in item.critical }) ?? untaken.first ?? newestFirst.first
        var top: WidgetTopIncident? = nil
        if let chosen: WidgetIncidentCandidate = pick {
            top = WidgetTopIncident(number: chosen.number, title: chosen.title, critical: chosen.critical, untaken: chosen.untaken, startedAt: chosen.startedAt)
        }
        return WidgetIncidentsData(openCount: open.count, untakenCount: untaken.count, top: top, updatedAt: updatedAt)
    }

    /// The worst services first (down, degraded, ok), keeping the given order inside a group.
    static func worstRows(_ rows: [WidgetServiceRow], limit: Int = WidgetLogic.visibleRows) -> [WidgetServiceRow] {
        func rank(_ health: WidgetHealth) -> Int {
            switch health {
            case .down: return 0
            case .degraded: return 1
            case .ok: return 2
            }
        }
        let order: [Int] = rows.indices.sorted { (a: Int, b: Int) -> Bool in
            let ra: Int = rank(rows[a].health)
            let rb: Int = rank(rows[b].health)
            if ra != rb { return ra < rb }
            return a < b
        }
        return order.prefix(max(0, limit)).map { (index: Int) -> WidgetServiceRow in rows[index] }
    }

    static func isStale(updatedAt: Date, now: Date) -> Bool {
        return now.timeIntervalSince(updatedAt) > staleAfter
    }

    /// "UTC+3", "UTC+5:30", "UTC-3", "UTC".
    static func offsetLabel(seconds: Int) -> String {
        if seconds == 0 { return "UTC" }
        let sign: String = seconds > 0 ? "+" : "-"
        let total: Int = abs(seconds) / 60
        let hours: Int = total / 60
        let minutes: Int = total % 60
        if minutes == 0 { return "UTC" + sign + String(hours) }
        return "UTC" + sign + String(hours) + ":" + String(format: "%02ld", minutes)
    }

    /// The offset of the schedule zone, only when it reads differently from the device zone at that moment; nil otherwise.
    static func zoneNote(schedule: TimeZone, device: TimeZone, at date: Date) -> String? {
        let scheduleOffset: Int = schedule.secondsFromGMT(for: date)
        if scheduleOffset == device.secondsFromGMT(for: date) { return nil }
        return offsetLabel(seconds: scheduleOffset)
    }

    /// Dates of the timeline entries: the data does not change between app writes, only the relative texts do.
    static func entryDates(from start: Date, step: TimeInterval, count: Int) -> [Date] {
        var dates: [Date] = []
        var index: Int = 0
        while index < max(1, count) {
            dates.append(start.addingTimeInterval(step * Double(index)))
            index += 1
        }
        return dates
    }
}
