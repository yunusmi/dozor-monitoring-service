import Combine
import Foundation

/// The app's side of the extras: home-screen widgets (M10) and the watch (M11). App target only.
///
/// Wiring (done in Core):
/// - signed in, once the incidents store exists: `attach(store:owner:)`;
/// - signed out, session expired, or launched without a session: `signedOut()`;
/// - the services and on-call screens: `publishServices(_:)`, `publishOnCall(_:)` after each successful load.
/// Incidents are published here from the store itself (its list, queue and load time), so no screen has to remember to do it.
@MainActor
final class AppExtrasBridge {
    static let shared: AppExtrasBridge = AppExtrasBridge(widgets: WidgetSnapshotStore.shared, watch: PhoneWatchBridge.shared)

    private let widgets: WidgetSnapshotStore
    private let watch: PhoneWatchBridge
    private weak var store: IncidentsStore?
    private var owner: String? = nil
    private var subscription: AnyCancellable? = nil
    /// Same visible content is not written again (every write reloads all widget timelines: a limited budget).
    private var incidentsGate: PublishGate<WidgetIncidentsData> = PublishGate<WidgetIncidentsData>(refreshEvery: ExtrasLogic.incidentsRenewal)
    private var watchGate: PublishGate<WatchContext> = PublishGate<WatchContext>(refreshEvery: ExtrasLogic.incidentsRenewal)

    init(widgets: WidgetSnapshotStore, watch: PhoneWatchBridge) {
        self.widgets = widgets
        self.watch = watch
    }

    /// `owner`: a stable per-account string, the same one the offline queue uses (`QueueOwner.make(targetStorage:userID:)`).
    func attach(store: IncidentsStore, owner: String) {
        if self.store === store && self.owner == owner { return }
        let previousOwner: String? = self.owner
        self.store = store
        self.owner = owner
        // True when the stored widget owner was another account (or none): that data is wiped now.
        let storedOwnerChanged: Bool = widgets.startSession(owner: owner)
        if storedOwnerChanged || previousOwner != owner {
            incidentsGate.reset()
            watchGate.reset()
        }
        watch.activate()
        if storedOwnerChanged || (previousOwner != nil && previousOwner != owner) {
            // The watch may still show the previous account's incidents: clear them BEFORE this account accepts commands.
            // Until the first load of this account the watch says "open Dozor on iPhone".
            watch.setHandler(nil, signedIn: true)
            watch.publish(WatchContext.awaiting(at: Date()))
        }
        watch.setHandler({ [weak self] (command: WatchCommand) async -> WatchReply in
            guard let bridge: AppExtrasBridge = self else { return WatchReply(outcome: .unavailable) }
            return await bridge.handle(command)
        }, signedIn: true)
        subscription = store.$incidents
            .combineLatest(store.$pending, store.$lastLoadedAt, store.$openTotal)
            .debounce(for: .milliseconds(300), scheduler: RunLoop.main)
            .sink { [weak self] _ in
                Task { @MainActor in
                    self?.publishIncidents()
                }
            }
    }

    /// Wipes the widget data and tells the watch. Safe to call when nothing is attached.
    func signedOut() {
        subscription = nil
        store = nil
        owner = nil
        incidentsGate.reset()
        watchGate.reset()
        widgets.endSession()
        watch.setHandler(nil, signedIn: false)
        watch.activate()
        watch.publish(WatchContext.signedOut(at: Date()))
    }

    /// Services of the environment on screen. Nil removes the tile's data (the widget then asks to open the app).
    func publishServices(_ data: WidgetServicesData?) {
        guard let owner: String = owner else { return }
        widgets.publishServices(owner: owner, data)
    }

    /// The signed-in person's shift (now or next) across all schedules that list them.
    func publishOnCall(_ data: WidgetOnCallData?) {
        guard let owner: String = owner else { return }
        widgets.publishOnCall(owner: owner, data)
    }

    // MARK: incidents

    /// Internal for tests: the store subscription calls it after a debounce.
    func publishIncidents() {
        guard let store: IncidentsStore = store, let owner: String = owner else { return }
        // Nothing loaded yet in this session: keep what the widgets and the watch have.
        guard let loadedAt: Date = store.lastLoadedAt else { return }
        let open: [Incident] = store.displayedIncidents.filter { (item: Incident) -> Bool in item.isOpen }
        let candidates: [WidgetIncidentCandidate] = open.map { (item: Incident) -> WidgetIncidentCandidate in
            WidgetIncidentCandidate(
                number: item.number,
                title: item.title,
                critical: item.severity == .critical,
                untaken: item.status == .triggered,
                startedAt: item.startedAt
            )
        }
        var data: WidgetIncidentsData = WidgetLogic.incidentsData(open: candidates, updatedAt: loadedAt)
        var context: WatchContext = WatchLogic.context(incidents: AppExtrasBridge.watchItems(open, store: store), updatedAt: loadedAt)
        // The count is the server's open filter, not the pages that happen to be loaded.
        if let total: Int = store.displayedOpenTotal {
            data.openCount = total
            context.openCount = total
        }
        if incidentsGate.shouldPublish(ExtrasLogic.content(data), now: loadedAt) {
            widgets.publishIncidents(owner: owner, data)
        }
        if watchGate.shouldPublish(ExtrasLogic.content(context), now: loadedAt) {
            watch.publish(context)
        }
    }

    private static func watchItems(_ incidents: [Incident], store: IncidentsStore) -> [WatchIncident] {
        return incidents.map { (item: Incident) -> WatchIncident in
            WatchIncident(
                id: item.id,
                number: item.number,
                title: item.title,
                critical: item.severity == .critical,
                state: AppExtrasBridge.watchState(item.status),
                ownedByMe: item.ackedBy == store.userID,
                escalated: item.escalated,
                queued: store.hasQueuedActions(for: item.id),
                startedAt: item.startedAt,
                escalateAt: item.escalateAt,
                escalationLevel: item.escalationLevel,
                manual: item.manual,
                hasPostmortem: item.hasPostmortem
            )
        }
    }

    private static func watchState(_ status: IncidentStatus) -> WatchIncidentState {
        switch status {
        case .triggered: return .triggered
        case .acknowledged: return .acknowledged
        case .resolved: return .resolved
        }
    }

    /// "Беру" from the watch goes through the same store as the phone's button: same idempotency key, same offline queue.
    private func handle(_ command: WatchCommand) async -> WatchReply {
        guard let store: IncidentsStore = store, owner != nil else { return WatchReply(outcome: .unavailable) }
        switch command.kind {
        case .ack:
            // Only an untaken incident of THIS account, as the phone shows it now (queued actions applied).
            let current: [WatchIncident] = AppExtrasBridge.watchItems(store.displayedIncidents, store: store)
            let queuedAcks: Set<String> = Set(store.pending.filter { (action: QueuedAction) -> Bool in action.kind == .ack }.map { (action: QueuedAction) -> String in action.incidentID })
            if let refusal: WatchOutcome = WatchLogic.ackRefusal(incidentID: command.incidentID, current: current, queuedAcks: queuedAcks) {
                return WatchReply(outcome: refusal)
            }
            let result: IncidentsStore.ActionResult = await store.perform(.ack, incidentID: command.incidentID)
            switch result {
            case .done: return WatchReply(outcome: .done)
            case .queued: return WatchReply(outcome: .queued)
            case .failed: return WatchReply(outcome: .failed)
            }
        }
    }
}
