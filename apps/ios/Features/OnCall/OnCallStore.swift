import Foundation
import SwiftUI

/// B3: schedules, the timeline of the chosen one and the names behind the user ids.
@MainActor
final class OnCallStore: ObservableObject {
    enum LoadState: Equatable {
        case idle
        case loading
        case loaded
        /// Localization key of the message.
        case failed(String)
    }

    @Published private(set) var schedules: [Schedule] = []
    @Published private(set) var selectedID: String? = nil
    @Published private(set) var timeline: Timeline? = nil
    @Published private(set) var members: [String: OrgMember] = [:]
    @Published private(set) var loadState: LoadState = .idle
    @Published private(set) var isStale: Bool = false
    @Published private(set) var lastLoadedAt: Date? = nil
    /// Set when the server refused a swap for the viewer's role (403): the button stays off. `Me` carries no role to know it earlier.
    @Published private(set) var swapForbidden: Bool = false

    let source: DozorSource
    let userID: String
    /// The viewer's own zone (profile).
    private(set) var viewerZone: TimeZone
    let clock: DozorClock
    /// Days of timeline loaded ahead: far enough to see the next shift of a rotation of several people.
    static let windowDays: Int = 35
    static let weekDays: Int = 7
    private var generation: Int = 0
    /// The on-call tile (M10). Nil: no widgets (demo, tests).
    private let extras: WidgetPublishing?
    private var onCallGate: PublishGate<WidgetOnCallData> = PublishGate<WidgetOnCallData>(refreshEvery: ExtrasLogic.onCallRenewal)

    init(source: DozorSource, userID: String, viewerZone: TimeZone = TimeZone.current, clock: DozorClock = DozorClock.system, extras: WidgetPublishing? = nil) {
        self.source = source
        self.userID = userID
        self.viewerZone = viewerZone
        self.clock = clock
        self.extras = extras
    }

    /// The widget is about the PERSON, not the schedule on screen: every schedule that lists the viewer is read (the chosen one from
    /// memory, the others from their own timeline) and `WidgetLogic.onCallDecision` picks the running or next shift across them.
    /// Back-to-back shifts are merged first, so "on call until" is the end of the whole run.
    private func publishExtras(schedules list: [Schedule], chosenID: String?, chosen: Timeline?, generation mine: Int) async {
        guard let extras: WidgetPublishing = extras else { return }
        // The other schedules that list the viewer are loaded in parallel (the screen already shows its own result).
        var loaded: [String: Timeline] = [:]
        if let chosenID: String = chosenID, let timeline: Timeline = chosen { loaded[chosenID] = timeline }
        let others: [Schedule] = list.filter { (item: Schedule) -> Bool in
            item.id != chosenID && ExtrasLogic.listsMe(item, userID: userID)
        }
        await withTaskGroup(of: (String, Timeline?).self) { (group: inout TaskGroup<(String, Timeline?)>) in
            for schedule in others {
                group.addTask { [self] in
                    let timeline: Timeline? = try? await self.loadTimeline(for: schedule)
                    return (schedule.id, timeline)
                }
            }
            for await (id, timeline) in group {
                if let timeline: Timeline = timeline { loaded[id] = timeline }
            }
        }
        var inputs: [WidgetScheduleInput] = []
        for schedule in list {
            inputs.append(ExtrasLogic.scheduleInput(schedule, userID: userID, timeline: loaded[schedule.id]))
        }
        // A newer refresh started meanwhile: its own result is the one to hand over.
        guard mine == generation else { return }
        let now: Date = clock.now()
        switch WidgetLogic.onCallDecision(schedules: inputs, now: now) {
        case .keep:
            return
        case .publish(let data):
            guard onCallGate.shouldPublish(ExtrasLogic.content(data), now: now) else { return }
            extras.publishOnCall(data)
        }
    }

    func markSwapForbidden() {
        swapForbidden = true
    }

    func setViewerZone(_ zone: TimeZone) {
        viewerZone = zone
        objectWillChange.send()
    }

    var schedule: Schedule? {
        return schedules.first(where: { (item: Schedule) -> Bool in item.id == selectedID })
    }

    /// Zone of the chosen schedule, UTC while none is loaded.
    var scheduleZone: TimeZone {
        return schedule?.zone ?? TimeZone(identifier: "UTC") ?? TimeZone.current
    }

    func refresh() async {
        generation += 1
        let mine: Int = generation
        if schedules.isEmpty { loadState = .loading }
        do {
            let list: [Schedule] = try await source.schedules()
            let chosen: Schedule? = list.first(where: { (item: Schedule) -> Bool in item.id == selectedID }) ?? list.first
            // Names are a nicety: a failure shows short ids instead and does not fail the screen.
            let people: [OrgMember] = (try? await source.members()) ?? []
            var loadedTimeline: Timeline? = nil
            if let schedule: Schedule = chosen {
                loadedTimeline = try await loadTimeline(for: schedule)
            }
            guard mine == generation else { return }
            schedules = list
            selectedID = chosen?.id
            timeline = loadedTimeline
            var table: [String: OrgMember] = [:]
            for person in people { table[person.userID] = person }
            members = table
            loadState = .loaded
            isStale = false
            lastLoadedAt = clock.now()
            await publishExtras(schedules: list, chosenID: chosen?.id, chosen: loadedTimeline, generation: mine)
        } catch {
            guard mine == generation else { return }
            if schedules.isEmpty || timeline == nil {
                // Nothing to show for the chosen schedule (first load or a switch that failed): an error with a retry, never "no shifts".
                loadState = .failed((error as? APIError)?.messageKey ?? "error.generic")
            } else {
                loadState = .loaded
                isStale = true
            }
        }
    }

    func select(schedule id: String) async {
        guard id != selectedID else { return }
        selectedID = id
        timeline = nil
        // The new schedule has no timeline yet: show a spinner, never "no shifts".
        loadState = .loading
        await refresh()
    }

    private func loadTimeline(for schedule: Schedule) async throws -> Timeline {
        let range: (from: Date, to: Date) = OnCallLogic.window(now: clock.now(), zone: schedule.zone, days: OnCallStore.windowDays)
        return try await source.timeline(scheduleID: schedule.id, from: range.from, to: range.to)
    }

    // MARK: derived

    func isMe(_ id: String) -> Bool {
        return id == userID
    }

    /// "Вы" for the viewer, the member's name, or a short id when the member list is not available.
    func name(for id: String) -> String {
        if isMe(id) { return L10n.string("oncall.you") }
        if let member: OrgMember = members[id] { return member.displayName }
        return L10n.format("oncall.member", String(id.prefix(4)))
    }

    func initials(for id: String) -> String {
        if isMe(id) { return L10n.string("oncall.you.initials") }
        if let member: OrgMember = members[id] { return member.initials }
        return String(id.prefix(2)).uppercased()
    }

    var onCallNow: OnCallNow? {
        guard let timeline: Timeline = timeline else { return nil }
        return OnCallLogic.now(timeline: timeline, at: clock.now())
    }

    /// The viewer's running or next shift.
    var myShift: OnCallSlot? {
        guard let timeline: Timeline = timeline else { return nil }
        return OnCallLogic.nextShift(for: userID, timeline: timeline, after: clock.now())
    }

    /// All running and coming shifts of the viewer in the loaded window (every layer).
    var mySlots: [OnCallSlot] {
        guard let timeline: Timeline = timeline else { return [] }
        return timeline.layers.flatMap { (layer: LayerTimeline) -> [OnCallSlot] in
            OnCallLogic.slots(of: layer).filter { (slot: OnCallSlot) -> Bool in slot.userID == userID }
        }
    }

    var week: [DayRotation] {
        guard let timeline: Timeline = timeline, let layer: LayerTimeline = OnCallLogic.primaryLayer(of: timeline) else { return [] }
        return OnCallLogic.days(from: clock.now(), count: OnCallStore.weekDays, zone: scheduleZone, slots: OnCallLogic.slots(of: layer))
    }

    /// People the viewer can offer a swap to: every member of the schedule's layers except the viewer (the rest of the company is not offered).
    var swapCandidates: [OrgMember] {
        var ids: [String] = []
        for layer in schedule?.layers ?? [] {
            for member in layer.members where member != userID && !ids.contains(member) { ids.append(member) }
        }
        return ids.map { (id: String) -> OrgMember in
            members[id] ?? OrgMember(userID: id, email: "", name: L10n.format("oncall.member", String(id.prefix(4))))
        }
    }
}

/// M6: offer a slice of the viewer's shift to a colleague.
@MainActor
final class SwapViewModel: ObservableObject {
    enum SendState: Equatable {
        case idle
        case sending
        case sent
        /// Localization key of the message.
        case failed(String)
    }

    @Published var start: Date
    @Published var end: Date
    @Published var chosenID: String?
    @Published private(set) var sendState: SendState = .idle
    @Published private(set) var showsValidation: Bool = false

    let scheduleID: String
    let scheduleZone: TimeZone
    let source: DozorSource
    let clock: DozorClock
    /// The viewer's own shifts: the slice must lie inside one of them.
    let ownSlots: [OnCallSlot]
    private let keys: ActionKeys
    private let onForbidden: (() -> Void)?

    init(scheduleID: String, scheduleZone: TimeZone, start: Date, end: Date, source: DozorSource, ownSlots: [OnCallSlot] = [], clock: DozorClock = DozorClock.system, keys: ActionKeys? = nil, onForbidden: (() -> Void)? = nil) {
        self.scheduleID = scheduleID
        self.scheduleZone = scheduleZone
        self.start = start
        self.end = end
        self.source = source
        self.clock = clock
        self.ownSlots = ownSlots
        self.keys = keys ?? ActionKeys()
        self.onForbidden = onForbidden
    }

    var validation: SwapValidation {
        return SwapValidation.check(start: start, end: end, now: clock.now(), chosen: chosenID, own: ownSlots)
    }

    /// The action is its content: another slot or another colleague is another action with its own key.
    var actionName: String {
        return "swap:" + scheduleID + ":" + (chosenID ?? "") + ":" + DozorDate.format(start) + ":" + DozorDate.format(end)
    }

    func send() async {
        guard sendState != .sending, sendState != .sent else { return }
        showsValidation = true
        guard validation == .ok, let target: String = chosenID else { return }
        sendState = .sending
        let action: String = actionName
        let key: String = keys.key(for: action)
        do {
            _ = try await source.createSwapRequest(scheduleID: scheduleID, toUserID: target, startsAt: start, endsAt: end, idempotencyKey: key)
            keys.settle(action, error: nil)
            sendState = .sent
        } catch {
            keys.settle(action, error: error)
            if (error as? APIError)?.code == "forbidden" { onForbidden?() }
            sendState = .failed((error as? APIError)?.messageKey ?? "error.generic")
        }
    }
}
