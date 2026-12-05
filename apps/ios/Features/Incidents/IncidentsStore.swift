import Foundation
import SwiftUI

/// Shared state of the incident screens (M2 list, B2 detail, B1 alert): the list, the offline queue and the actions.
@MainActor
final class IncidentsStore: ObservableObject {
    enum Filter: String, CaseIterable, Equatable {
        case open
        case mine
        case all
    }

    enum LoadState: Equatable {
        case idle
        case loading
        case loaded
        /// Localization key of the message.
        case failed(String)
    }

    enum ActionResult: Equatable {
        case done
        /// No connection: the action waits in the offline queue and shows as applied locally.
        case queued
        /// Localization key of the message.
        case failed(String)
    }

    @Published private(set) var incidents: [Incident] = []
    @Published private(set) var nextCursor: String? = nil
    @Published private(set) var loadState: LoadState = .idle
    @Published private(set) var pending: [QueuedAction] = []
    @Published private(set) var alertIncident: Incident? = nil
    @Published var filter: Filter = .open
    /// One-time message for the user: actions the server refused or that could not be sent (nil when there is none).
    @Published var queueNotice: String? = nil
    /// Grows each time a flush sent something: open screens reload what they show.
    @Published private(set) var flushGeneration: Int = 0
    /// When the list on screen was loaded; shown as "as of" while a refresh fails.
    @Published private(set) var lastLoadedAt: Date? = nil
    @Published private(set) var isStale: Bool = false
    /// Open incidents (triggered + acknowledged) as the SERVER counts them, not as far as pages were loaded. Nil until the first
    /// count. Only requested while `countsOpenOnServer` is on (widgets and watch show a count that must not depend on paging).
    @Published private(set) var openTotal: Int? = nil
    var countsOpenOnServer: Bool = false
    /// The count is asked at most this often, unless an action or the loaded list says it changed.
    static let openCountInterval: TimeInterval = 60
    private var openCountedAt: Date? = nil
    private var openCountDirty: Bool = true
    private var openCountedLoaded: Int? = nil
    /// Pages followed per status when counting: a bound against a server that never ends a cursor.
    static let maxCountPages: Int = 20

    let source: DozorSource
    let userID: String
    let clock: DozorClock
    let timeZone: TimeZone

    private let queue: OfflineActionQueue
    private let makeKey: @Sendable () -> String
    private let monitor: NetworkMonitor
    /// One Idempotency-Key per logical action: kept after a failure that may be retried, dropped on success or a definite 4xx.
    private var keys: [String: String] = [:]
    private var dismissedAlerts: Set<String>
    private let defaults: UserDefaults
    private let dismissedKey: String
    /// Dismissals are remembered across launches, but only the latest ones.
    static let maxRememberedDismissals: Int = 200
    private var isLoadingMore: Bool = false
    private var isRefreshing: Bool = false

    init(
        source: DozorSource,
        queue: OfflineActionQueue,
        userID: String,
        timeZone: TimeZone = TimeZone.current,
        clock: DozorClock = DozorClock.system,
        makeKey: @escaping @Sendable () -> String = { UUID().uuidString },
        monitor: NetworkMonitor = NetworkMonitor(),
        owner: String = "local",
        defaults: UserDefaults = UserDefaults.standard
    ) {
        self.defaults = defaults
        self.dismissedKey = "dozor.alert.dismissed." + owner
        self.dismissedAlerts = Set(defaults.stringArray(forKey: "dozor.alert.dismissed." + owner) ?? [])
        self.source = source
        self.queue = queue
        self.userID = userID
        self.timeZone = timeZone
        self.clock = clock
        self.makeKey = makeKey
        self.monitor = monitor
    }

    deinit {
        monitor.stop()
    }

    /// Wires a store to the session: real queue file, the profile time zone.
    static func make(session: SessionManager, user: SessionUser) -> IncidentsStore {
        let queue: OfflineActionQueue = session.offlineQueue(for: user)
        let owner: String = QueueOwner.make(targetStorage: session.target.storageValue, userID: user.id)
        return IncidentsStore(source: session.source, queue: queue, userID: user.id, timeZone: IncidentFormat.timeZone(named: user.timezone), owner: owner)
    }

    // MARK: network

    /// Starts watching the network: when it comes back the queue is sent and the list is refreshed.
    func startMonitoring() {
        monitor.start { [weak self] in
            Task { @MainActor [weak self] in
                await self?.refresh()
            }
        }
    }

    // MARK: list

    /// Displayed form of an incident: the server state with queued actions applied.
    func displayed(_ incident: Incident) -> Incident {
        return incident.applying(pending, userID: userID)
    }

    var displayedIncidents: [Incident] {
        return incidents.map { (item: Incident) -> Incident in displayed(item) }
    }

    var openCount: Int {
        return displayedIncidents.filter { (item: Incident) -> Bool in item.isOpen }.count
    }

    var visibleIncidents: [Incident] {
        let all: [Incident] = displayedIncidents
        switch filter {
        case .open: return all.filter { (item: Incident) -> Bool in item.isOpen }
        case .mine: return all.filter { (item: Incident) -> Bool in item.ackedBy == userID }
        case .all: return all
        }
    }

    func isQueued(_ kind: QueuedActionKind, incidentID: String) -> Bool {
        return pending.contains(where: { (action: QueuedAction) -> Bool in action.kind == kind && action.incidentID == incidentID })
    }

    func hasQueuedActions(for incidentID: String) -> Bool {
        return pending.contains(where: { (action: QueuedAction) -> Bool in action.incidentID == incidentID })
    }

    /// Sends what waits in the queue, then reloads the first page.
    func refresh() async {
        guard !isRefreshing else { return }
        isRefreshing = true
        defer { isRefreshing = false }
        await flushQueue()
        if incidents.isEmpty { loadState = .loading }
        do {
            let page: IncidentPage = try await source.listIncidents(status: nil, cursor: nil, limit: IncidentLimits.pageLimit)
            incidents = page.items
            nextCursor = page.nextCursor
            loadState = .loaded
            isStale = false
            updateAlert()
            // The count is settled BEFORE `lastLoadedAt` moves, so one refresh is one publish to the widgets.
            if countsOpenOnServer { await refreshOpenTotalIfNeeded(loadedOpen: page.items.filter { (item: Incident) -> Bool in item.isOpen }.count) }
            lastLoadedAt = clock.now()
        } catch let error as APIError {
            // A failed refresh keeps what is on screen (offline reading of the last list), marked with its age.
            if incidents.isEmpty { loadState = .failed(error.messageKey) } else { loadState = .loaded; isStale = true }
        } catch {
            if incidents.isEmpty { loadState = .failed("error.generic") } else { loadState = .loaded; isStale = true }
        }
    }

    /// The open filter as requests: one per open status, followed to the end (bounded). A failed request keeps the last count.
    func refreshOpenTotal() async {
        var total: Int = 0
        for status in [IncidentStatus.triggered, IncidentStatus.acknowledged] {
            var cursor: String? = nil
            var pages: Int = 0
            repeat {
                guard let page: IncidentPage = try? await source.listIncidents(status: status, cursor: cursor, limit: IncidentLimits.countPageLimit) else { return }
                total += page.items.count
                cursor = page.nextCursor
                pages += 1
            } while cursor != nil && pages < IncidentsStore.maxCountPages
            // The cap was hit: the count would be an undercount. Unknown (nil) makes the consumers use the loaded pages.
            if cursor != nil {
                if openTotal != nil { openTotal = nil }
                openCountedAt = clock.now()
                openCountDirty = false
                return
            }
        }
        openCountedAt = clock.now()
        openCountDirty = false
        if openTotal != total { openTotal = total }
    }

    /// Throttled: once per `openCountInterval`, sooner when an action ran or the number of open incidents on the loaded page changed.
    private func refreshOpenTotalIfNeeded(loadedOpen: Int) async {
        let changed: Bool = openCountedLoaded != loadedOpen
        openCountedLoaded = loadedOpen
        let due: Bool = openCountedAt.map { (at: Date) -> Bool in
            let age: TimeInterval = clock.now().timeIntervalSince(at)
            return age >= IncidentsStore.openCountInterval || age < 0
        } ?? true
        if openCountDirty || changed || due { await refreshOpenTotal() }
    }

    /// The server's open count with queued actions applied, like `displayedIncidents`: a queued resolve of an incident that is open on the
    /// server is subtracted. Nil while unknown.
    var displayedOpenTotal: Int? {
        guard let total: Int = openTotal else { return nil }
        let serverOpen: Int = incidents.filter { (item: Incident) -> Bool in item.isOpen }.count
        let shownOpen: Int = displayedIncidents.filter { (item: Incident) -> Bool in item.isOpen }.count
        return max(0, total - max(0, serverOpen - shownOpen))
    }

    func loadMore() async {
        guard let cursor: String = nextCursor, !isLoadingMore else { return }
        isLoadingMore = true
        defer { isLoadingMore = false }
        do {
            let page: IncidentPage = try await source.listIncidents(status: nil, cursor: cursor, limit: IncidentLimits.pageLimit)
            let known: Set<String> = Set(incidents.map { (item: Incident) -> String in item.id })
            incidents.append(contentsOf: page.items.filter { (item: Incident) -> Bool in !known.contains(item.id) })
            nextCursor = page.nextCursor
            updateAlert()
        } catch {
            // The next scroll tries again.
        }
    }

    // MARK: queue

    func reloadPending() async {
        pending = await queue.pending
    }

    @discardableResult
    func flushQueue() async -> QueueFlushResult {
        await reloadPending()
        // While the network path is unsatisfied nothing is sent: the queue just waits (the monitor triggers a refresh when it is back).
        if pending.isEmpty || !monitor.isOnline { return QueueFlushResult(remaining: pending.count) }
        let client: DozorSource = source
        let result: QueueFlushResult = await queue.flush(now: clock.now(), countsTimeouts: monitor.isOnline, send: { (action: QueuedAction) async throws -> Void in
            try await client.performQueued(action)
        })
        await reloadPending()
        if result.sent > 0 { flushGeneration += 1; openCountDirty = true }
        if !result.rejected.isEmpty { announceRejected(result.rejected) }
        return result
    }

    /// Tells the user which queued actions were dropped for good, and gives back the text of a note that was lost.
    private func announceRejected(_ rejected: [QueuedAction]) {
        var kinds: [String] = []
        for action in rejected {
            let name: String = L10n.string("incident.kind." + action.kind.rawValue)
            if !kinds.contains(name) { kinds.append(name) }
        }
        var message: String = L10n.format("incident.queue.rejected", rejected.count, kinds.joined(separator: ", "))
        for action in rejected where action.kind == .note {
            if let text: String = action.noteText { message += "\n" + L10n.format("incident.queue.rejected.note", text) }
        }
        queueNotice = queueNotice.map { (old: String) -> String in old + "\n" + message } ?? message
    }

    /// Sign-out: the queue of this user is dropped.
    func clearQueue() async {
        await queue.close()
        pending = []
    }

    // MARK: actions

    private func merge(_ updated: Incident) {
        if let position: Int = incidents.firstIndex(where: { $0.id == updated.id }) {
            incidents[position] = updated
        }
        openCountDirty = true
        updateAlert()
    }

    /// Runs one logical action. No connection or a retryable failure puts it in the offline queue with the SAME key it was tried with.
    /// For an escalation, `expectLevel` is a server-confirmed level the caller knows (the loaded detail); the level sent and queued is
    /// always a confirmed one, the larger of that and the list's, never the optimistic one raised by queued actions. So two escalations
    /// taken offline carry the same level and the second one is stale on replay (200, nobody is paged twice).
    func perform(_ kind: QueuedActionKind, incidentID: String, note: String? = nil, expectLevel: Int? = nil) async -> ActionResult {
        var level: Int? = nil
        if kind == .escalate {
            let listed: Int? = incidents.first(where: { (item: Incident) -> Bool in item.id == incidentID })?.escalationLevel
            level = [expectLevel, listed].compactMap { (value: Int?) -> Int? in value }.max()
        }
        let trimmed: String? = note?.trimmingCharacters(in: .whitespacesAndNewlines)
        if kind == .note {
            guard let text: String = trimmed, !text.isEmpty else { return .failed("incident.note.empty") }
            guard text.count <= IncidentLimits.maxNoteLength else { return .failed("incident.note.tooLong") }
        }
        // FIFO per incident: while something for this incident waits in the queue, the new action goes behind it.
        await reloadPending()
        if hasQueuedActions(for: incidentID) {
            do {
                let queued: QueuedAction = try await queue.enqueue(kind: kind, incidentID: incidentID, noteText: trimmed, key: makeKey(), expectLevel: level, now: clock.now())
                await reloadPending()
                updateAlert()
                let flushed: QueueFlushResult = await flushQueue()
                if flushed.rejected.contains(where: { (action: QueuedAction) -> Bool in action.id == queued.id }) {
                    // Refused for good (the notice already says so): not done, the caller keeps what the user typed.
                    await refresh()
                    return .failed("incident.queue.rejectedOne")
                }
                await refresh()
                return isPendingNow(queued.id) ? .queued : .done
            } catch OfflineQueueError.full {
                return .failed("incident.queue.full")
            } catch {
                return .failed("error.generic")
            }
        }
        // The server hashes the body: the same key with another expect_level would be an idempotency conflict, so the level is part of the key.
        let logical: String = kind.rawValue + "|" + incidentID + "|" + (trimmed ?? "") + (level.map { (value: Int) -> String in "|L" + String(value) } ?? "")
        let key: String = keys[logical] ?? makeKey()
        keys[logical] = key
        do {
            switch kind {
            case .ack:
                merge(try await source.ackIncident(id: incidentID, source: .ios, idempotencyKey: key))
            case .escalate:
                merge(try await source.escalateIncident(id: incidentID, expectLevel: level, idempotencyKey: key))
            case .resolve:
                merge(try await source.resolveIncident(id: incidentID, idempotencyKey: key))
            case .note:
                _ = try await source.noteIncident(id: incidentID, text: trimmed ?? "", idempotencyKey: key)
            }
            keys[logical] = nil
            return .done
        } catch let error as APIError {
            if error.isRetryable {
                do {
                    _ = try await queue.enqueue(kind: kind, incidentID: incidentID, noteText: trimmed, key: key, expectLevel: level, now: clock.now())
                    keys[logical] = nil
                    await reloadPending()
                    updateAlert()
                    return .queued
                } catch OfflineQueueError.full {
                    return .failed("incident.queue.full")
                } catch {
                    return .failed("error.generic")
                }
            }
            if error.isDefiniteClientError { keys[logical] = nil }
            // The incident changed under us (already resolved, or gone): show the real state. A 2xx with an unreadable body is not queued
            // (the action may have been applied; a retry carries the same key), the list is reloaded as well.
            if case .server(let status, _, _, _) = error, status == 409 || status == 404 {
                await refresh()
            } else if error == .invalidResponse {
                await refresh()
            }
            return .failed(error.messageKey)
        } catch {
            return .failed("error.generic")
        }
    }

    private func isPendingNow(_ id: String) -> Bool {
        return pending.contains(where: { (action: QueuedAction) -> Bool in action.id == id })
    }

    /// Snooze mutes this person's NON-critical notifications for `minutes` (Q-40). It needs the server: it is not queued.
    func snooze(incidentID: String, minutes: Int) async -> ActionResult {
        let logical: String = "snooze|" + incidentID + "|" + String(minutes)
        let key: String = keys[logical] ?? makeKey()
        keys[logical] = key
        do {
            merge(try await source.snoozeIncident(id: incidentID, minutes: minutes, idempotencyKey: key))
            keys[logical] = nil
            return .done
        } catch let error as APIError {
            if error.isDefiniteClientError { keys[logical] = nil }
            return .failed(error.messageKey)
        } catch {
            return .failed("error.generic")
        }
    }

    // MARK: B1 alert

    /// Picks the critical incident nobody has taken yet (queued acks count as taken) that was not dismissed.
    func updateAlert() {
        let candidate: Incident? = displayedIncidents.first(where: { (item: Incident) -> Bool in
            item.severity == .critical && item.status == .triggered && !dismissedAlerts.contains(item.id)
        })
        if alertIncident?.id != candidate?.id || alertIncident != candidate {
            alertIncident = candidate
        }
    }

    /// Closes B1 without acting: the incident stays open and escalation continues.
    func dismissAlert() {
        if let current: Incident = alertIncident {
            dismissedAlerts.insert(current.id)
            rememberDismissals()
        }
        alertIncident = nil
    }

    private func rememberDismissals() {
        // A Set has no order; cutting to the bound drops arbitrary old ids, which only means an old incident may alert again.
        let kept: [String] = Array(dismissedAlerts.prefix(IncidentsStore.maxRememberedDismissals))
        defaults.set(kept, forKey: dismissedKey)
    }
}
