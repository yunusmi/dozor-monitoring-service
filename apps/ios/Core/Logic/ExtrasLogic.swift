import Foundation

/// What the services and on-call screens need from the widget side. `AppExtrasBridge` is the real one; tests use a recorder.
@MainActor
protocol WidgetPublishing: AnyObject {
    func publishServices(_ data: WidgetServicesData?)
    func publishOnCall(_ data: WidgetOnCallData?)
}

extension AppExtrasBridge: WidgetPublishing {}

/// Decides whether a value is worth handing to the widgets again. Every write that changes the stored bytes makes WidgetKit reload
/// all timelines (a limited budget), and `updatedAt` always changes. So: the same content is skipped, except that it is renewed
/// once `refreshEvery` has passed, so the widget does not call fresh data "old" (`WidgetLogic.staleAfter`).
struct PublishGate<Value: Equatable> {
    private var last: Value?
    private var lastAt: Date?
    private var published: Bool = false
    let refreshEvery: TimeInterval

    init(refreshEvery: TimeInterval) {
        self.refreshEvery = refreshEvery
    }

    /// `content` must not carry the load time. True means: publish it now (and the gate remembers that).
    mutating func shouldPublish(_ content: Value?, now: Date) -> Bool {
        if published, last == content, let at: Date = lastAt, now.timeIntervalSince(at) < refreshEvery, now >= at {
            return false
        }
        published = true
        last = content
        lastAt = now
        return true
    }

    mutating func reset() {
        published = false
        last = nil
        lastAt = nil
    }
}

/// Pure mapping from the app's models to the widget data.
enum ExtrasLogic {
    /// The services tile is renewed at least this often while the screen keeps loading (under `WidgetLogic.staleAfter`).
    static let servicesRenewal: TimeInterval = 5 * 60
    /// The on-call tile does not age by itself (the decision uses the shift times), so a renewal is rare.
    static let onCallRenewal: TimeInterval = 30 * 60

    static func health(_ state: ServiceState) -> WidgetHealth? {
        switch state {
        case .ok, .maintenance: return .ok
        case .warning: return .degraded
        case .critical: return .down
        // Unknown is not "ok": the service is counted in the total but has no row.
        case .noData: return nil
        }
    }

    static func servicesData(envName: String, services: [Service], states: [String: ServiceState], updatedAt: Date) -> WidgetServicesData {
        var rows: [WidgetServiceRow] = []
        for service in services {
            guard let state: ServiceState = states[service.id], let health: WidgetHealth = health(state) else { continue }
            rows.append(WidgetServiceRow(name: service.name, health: health, detail: nil))
        }
        let healthy: Int = services.filter { (service: Service) -> Bool in states[service.id] == .ok }.count
        return WidgetServicesData(
            projectName: nil,
            envName: envName,
            ok: healthy,
            total: services.count,
            rows: WidgetLogic.worstRows(rows, limit: WidgetServicesData.maxRows),
            updatedAt: updatedAt
        )
    }

    /// The same data with a fixed time: what the gate compares.
    static func content(_ data: WidgetServicesData?) -> WidgetServicesData? {
        guard var value: WidgetServicesData = data else { return nil }
        value.updatedAt = Date(timeIntervalSince1970: 0)
        return value
    }

    static func content(_ data: WidgetIncidentsData?) -> WidgetIncidentsData? {
        guard var value: WidgetIncidentsData = data else { return nil }
        value.updatedAt = Date(timeIntervalSince1970: 0)
        return value
    }

    static func content(_ context: WatchContext) -> WatchContext {
        var value: WatchContext = context
        value.updatedAt = Date(timeIntervalSince1970: 0)
        return value
    }

    /// The incidents tile renews at least this often while the app keeps loading (under `WidgetLogic.staleAfter`).
    static let incidentsRenewal: TimeInterval = 5 * 60

    static func content(_ data: WidgetOnCallData?) -> WidgetOnCallData? {
        guard var value: WidgetOnCallData = data else { return nil }
        value.updatedAt = Date(timeIntervalSince1970: 0)
        return value
    }

    /// Back-to-back shifts of one person (also from different layers) are one shift for the tile: "on call until" is the end of the
    /// whole run, not of its first piece (same rule as Android `OnCallLogic.mineCurrentOrNext`).
    static func mergedShifts(_ slots: [OnCallSlot]) -> [WidgetShiftInput] {
        let sorted: [OnCallSlot] = slots.sorted { (a: OnCallSlot, b: OnCallSlot) -> Bool in
            if a.startsAt != b.startsAt { return a.startsAt < b.startsAt }
            return a.endsAt < b.endsAt
        }
        var result: [WidgetShiftInput] = []
        for slot in sorted where slot.endsAt > slot.startsAt {
            if let last: WidgetShiftInput = result.last, slot.startsAt <= last.endsAt {
                result[result.count - 1].endsAt = max(last.endsAt, slot.endsAt)
            } else {
                result.append(WidgetShiftInput(startsAt: slot.startsAt, endsAt: slot.endsAt))
            }
        }
        return result
    }

    static func listsMe(_ schedule: Schedule, userID: String) -> Bool {
        return schedule.layers.contains(where: { (layer: ScheduleLayer) -> Bool in layer.members.contains(userID) })
    }

    /// One schedule as `WidgetLogic.onCallDecision` wants it. A nil timeline (not loaded) gives `myShifts == nil`.
    static func scheduleInput(_ schedule: Schedule, userID: String, timeline: Timeline?) -> WidgetScheduleInput {
        var shifts: [WidgetShiftInput]? = nil
        if let loaded: Timeline = timeline {
            var mine: [OnCallSlot] = []
            for layer in loaded.layers {
                mine.append(contentsOf: OnCallLogic.slots(of: layer).filter { (slot: OnCallSlot) -> Bool in slot.userID == userID })
            }
            shifts = mergedShifts(mine)
        }
        return WidgetScheduleInput(timeZone: schedule.timezone, listsMe: listsMe(schedule, userID: userID), myShifts: shifts)
    }
}
