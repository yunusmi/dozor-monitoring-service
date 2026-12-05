import Foundation

/// State of B2 for one incident: the loaded detail, the note field and the busy flag. Actions go through the shared store.
@MainActor
final class IncidentDetailViewModel: ObservableObject {
    @Published private(set) var detail: IncidentDetail? = nil
    @Published private(set) var loadState: IncidentsStore.LoadState = .idle
    @Published var noteText: String = ""
    @Published private(set) var isBusy: Bool = false
    /// Localization key of the last message (error or "saved offline"); the view shows it once.
    @Published var message: String? = nil

    let incidentID: String
    private let store: IncidentsStore

    init(store: IncidentsStore, incidentID: String) {
        self.store = store
        self.incidentID = incidentID
    }

    func load() async {
        if detail == nil { loadState = .loading }
        do {
            detail = try await store.source.incident(id: incidentID)
            loadState = .loaded
        } catch let error as APIError {
            loadState = detail == nil ? .failed(error.messageKey) : .loaded
        } catch {
            loadState = detail == nil ? .failed("error.generic") : .loaded
        }
    }

    /// Ack, escalate or resolve.
    func run(_ kind: QueuedActionKind) async {
        await execute(kind, note: nil)
    }

    func sendNote() async {
        await execute(.note, note: noteText)
    }

    private func execute(_ kind: QueuedActionKind, note: String?) async {
        guard !isBusy else { return }
        isBusy = true
        defer { isBusy = false }
        let result: IncidentsStore.ActionResult = await store.perform(kind, incidentID: incidentID, note: note, expectLevel: kind == .escalate ? detail?.incident.escalationLevel : nil)
        switch result {
        case .done:
            if kind == .note { noteText = "" }
            await load()
        case .queued:
            if kind == .note { noteText = "" }
            message = "incident.queued.info"
        case .failed(let key):
            message = key
        }
    }

    /// Notes typed offline that are not on the server yet (shown at the end of the timeline).
    var queuedNotes: [QueuedAction] {
        return store.pending.filter { (action: QueuedAction) -> Bool in action.kind == .note && action.incidentID == incidentID }
    }

    /// The incident as the screen shows it: the freshest of the list and the loaded detail, with queued actions applied.
    var incident: Incident? {
        let listed: Incident? = store.incidents.first(where: { (item: Incident) -> Bool in item.id == incidentID })
        let loaded: Incident? = detail?.incident
        if let first: Incident = listed, let second: Incident = loaded { return store.displayed(freshest(first, second)) }
        if let only: Incident = listed ?? loaded { return store.displayed(only) }
        return nil
    }

    /// Statuses only move forward (triggered -> acknowledged -> resolved): the further one wins.
    private func freshest(_ a: Incident, _ b: Incident) -> Incident {
        func rank(_ item: Incident) -> Int {
            switch item.status {
            case .triggered: return 0
            case .acknowledged: return 1
            case .resolved: return 2
            }
        }
        return rank(b) > rank(a) ? b : a
    }
}
