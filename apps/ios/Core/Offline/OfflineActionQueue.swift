import Foundation

/// Incident actions that can wait for the network (snooze cannot: it is time bound).
enum QueuedActionKind: String, Codable, Equatable, Sendable {
    case ack
    case escalate
    case resolve
    case note
}

/// One action taken while the server was out of reach. `id` is its Idempotency-Key and never changes,
/// so a resend (or a repeat of a request that did reach the server) cannot be applied twice.
struct QueuedAction: Codable, Equatable, Identifiable, Sendable {
    let id: String
    let kind: QueuedActionKind
    let incidentID: String
    let noteText: String?
    let createdAt: Date
}

enum OfflineQueueError: Error, Equatable {
    /// The bounded queue is full: the action is refused instead of silently dropping an older one.
    case full
    case emptyNote
    case noteTooLong
}

/// Where the queue lives between launches.
protocol QueueStoring: Sendable {
    func load() -> [QueuedAction]
    func save(_ actions: [QueuedAction])
    func clear()
}

final class InMemoryQueueStore: QueueStoring, @unchecked Sendable {
    private let lock: NSLock = NSLock()
    private var actions: [QueuedAction]

    init(_ initial: [QueuedAction] = []) {
        self.actions = initial
    }

    func load() -> [QueuedAction] {
        lock.lock(); defer { lock.unlock() }
        return actions
    }

    func save(_ newActions: [QueuedAction]) {
        lock.lock(); defer { lock.unlock() }
        actions = newActions
    }

    func clear() {
        lock.lock(); defer { lock.unlock() }
        actions = []
    }
}

/// A JSON file in Application Support (the app container): no secrets in it (action kind, incident id, note text, key),
/// written with file protection `completeUntilFirstUserAuthentication` and kept out of backups.
struct FileQueueStore: QueueStoring {
    let url: URL

    init(url: URL = FileQueueStore.defaultURL()) {
        self.url = url
    }

    static func defaultURL() -> URL {
        let base: URL = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSTemporaryDirectory())
        return base.appendingPathComponent("dozor-offline-queue.json")
    }

    func load() -> [QueuedAction] {
        guard let data: Data = try? Data(contentsOf: url) else { return [] }
        let decoder: JSONDecoder = JSONDecoder()
        decoder.dateDecodingStrategy = .secondsSince1970
        return (try? decoder.decode([QueuedAction].self, from: data)) ?? []
    }

    func save(_ actions: [QueuedAction]) {
        let encoder: JSONEncoder = JSONEncoder()
        encoder.dateEncodingStrategy = .secondsSince1970
        guard let data: Data = try? encoder.encode(actions) else { return }
        let directory: URL = url.deletingLastPathComponent()
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        do {
            try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        } catch {
            return
        }
        var values: URLResourceValues = URLResourceValues()
        values.isExcludedFromBackup = true
        var target: URL = url
        try? target.setResourceValues(values)
    }

    func clear() {
        try? FileManager.default.removeItem(at: url)
    }
}

/// Outcome of one flush.
struct QueueFlushResult: Equatable, Sendable {
    /// Actions the server accepted.
    var sent: Int = 0
    /// Actions the server refused for good (a definite 4xx, for example 409 on an already resolved incident): removed.
    var rejected: [QueuedAction] = []
    /// Still waiting (no connection, 5xx, 429, expired session).
    var remaining: Int = 0
}

/// FIFO queue of offline actions. Bounded; an action keeps its key for its whole life; the order is kept
/// (a flush stops at the first action that cannot be sent right now).
actor OfflineActionQueue {
    static let defaultCapacity: Int = 50

    private let store: QueueStoring
    private let capacity: Int
    private var actions: [QueuedAction]
    private var isFlushing: Bool = false

    init(store: QueueStoring, capacity: Int = OfflineActionQueue.defaultCapacity) {
        self.store = store
        self.capacity = max(1, capacity)
        // A damaged or oversized file is cut to the bound; the oldest actions win (they were taken first).
        self.actions = Array(store.load().prefix(max(1, capacity)))
    }

    var pending: [QueuedAction] { return actions }
    var count: Int { return actions.count }

    /// Adds an action. `key` is the Idempotency-Key the action was first tried with (online attempt), or nil for a new one.
    /// The same ack/escalate/resolve for an incident that is already queued returns the queued one (no second key, no double apply).
    @discardableResult
    func enqueue(kind: QueuedActionKind, incidentID: String, noteText: String? = nil, key: String? = nil, now: Date = Date()) throws -> QueuedAction {
        var text: String? = nil
        if kind == .note {
            let trimmed: String = (noteText ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { throw OfflineQueueError.emptyNote }
            guard trimmed.count <= IncidentLimits.maxNoteLength else { throw OfflineQueueError.noteTooLong }
            text = trimmed
        }
        if let existing: QueuedAction = actions.first(where: { $0.kind == kind && $0.incidentID == incidentID && $0.noteText == text }) {
            return existing
        }
        guard actions.count < capacity else { throw OfflineQueueError.full }
        let action: QueuedAction = QueuedAction(id: key ?? UUID().uuidString, kind: kind, incidentID: incidentID, noteText: text, createdAt: now)
        actions.append(action)
        store.save(actions)
        return action
    }

    /// Sends the queued actions in order through `send` (which must use `action.id` as the Idempotency-Key).
    /// Only one flush runs at a time; a second call returns at once.
    func flush(send: @Sendable (QueuedAction) async throws -> Void) async -> QueueFlushResult {
        var result: QueueFlushResult = QueueFlushResult()
        guard !isFlushing else {
            result.remaining = actions.count
            return result
        }
        isFlushing = true
        defer { isFlushing = false }
        while let next: QueuedAction = actions.first {
            do {
                try await send(next)
                result.sent += 1
                remove(next.id)
            } catch let error as APIError {
                if error == .unauthenticated || error == .cancelled || error.isRetryable { break }
                // A definite refusal: this key will never succeed, keeping it would block the queue.
                result.rejected.append(next)
                remove(next.id)
            } catch {
                break
            }
        }
        result.remaining = actions.count
        return result
    }

    private func remove(_ id: String) {
        actions.removeAll(where: { $0.id == id })
        store.save(actions)
    }

    /// Drops everything (sign-out: another user must never send these).
    func clear() {
        actions = []
        store.clear()
    }
}

/// Sends one queued action with its own key.
enum QueuedActionSender {
    static func send(_ action: QueuedAction, via source: DozorSource, platform: ActionSource = .ios) async throws {
        switch action.kind {
        case .ack:
            _ = try await source.ackIncident(id: action.incidentID, source: platform, idempotencyKey: action.id)
        case .escalate:
            _ = try await source.escalateIncident(id: action.incidentID, idempotencyKey: action.id)
        case .resolve:
            _ = try await source.resolveIncident(id: action.incidentID, idempotencyKey: action.id)
        case .note:
            _ = try await source.noteIncident(id: action.incidentID, text: action.noteText ?? "", idempotencyKey: action.id)
        }
    }
}
