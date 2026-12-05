import Foundation
import CryptoKit

/// Incident actions that can wait for the network (snooze cannot: it is time bound).
enum QueuedActionKind: String, Codable, Equatable, Sendable {
    case ack
    case escalate
    case resolve
    case note
}

/// One action taken while the server was out of reach. `id` is its Idempotency-Key and never changes,
/// so a resend (or a repeat of a request that did reach the server) cannot be applied twice.
struct QueuedAction: Encodable, Equatable, Identifiable, Sendable {
    let id: String
    let kind: QueuedActionKind
    let incidentID: String
    let noteText: String?
    let createdAt: Date
    /// Failed sends so far (retryable failures only). At `OfflineActionQueue.maxAttempts` the action is dropped with a notice.
    var attempts: Int = 0
    /// For an escalation: the `escalation_level` the user saw, sent as `expect_level` so a replay cannot page one level more.
    var expectLevel: Int? = nil

    enum CodingKeys: String, CodingKey {
        case id, kind, incidentID, noteText, createdAt, attempts, expectLevel
    }
}

extension QueuedAction: Decodable {
    /// Fields added after the first release are read with `decodeIfPresent`, so a queue file written by an older build still loads.
    init(from decoder: Decoder) throws {
        let c: KeyedDecodingContainer<CodingKeys> = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            id: try c.decode(String.self, forKey: .id),
            kind: try c.decode(QueuedActionKind.self, forKey: .kind),
            incidentID: try c.decode(String.self, forKey: .incidentID),
            noteText: try c.decodeIfPresent(String.self, forKey: .noteText),
            createdAt: try c.decode(Date.self, forKey: .createdAt),
            attempts: try c.decodeIfPresent(Int.self, forKey: .attempts) ?? 0,
            expectLevel: try c.decodeIfPresent(Int.self, forKey: .expectLevel)
        )
    }
}

/// Who a queue belongs to: the server plus the user. A queue is never read or sent by anyone else.
enum QueueOwner {
    static func make(targetStorage: String, userID: String) -> String {
        return targetStorage + "|" + userID
    }
}

enum OfflineQueueError: Error, Equatable {
    /// The bounded queue is full: the action is refused instead of silently dropping an older one.
    case full
    case emptyNote
    case noteTooLong
    /// The session ended: nothing may be queued any more.
    case closed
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
/// The file is bound to an owner (server + user): its name is a hash of the owner and the owner is repeated inside,
/// so a file that belongs to someone else reads as an empty queue.
struct FileQueueStore: QueueStoring {
    static let writeOptions: Data.WritingOptions = [.atomic, .completeFileProtectionUntilFirstUserAuthentication]

    private struct Payload: Encodable, Decodable {
        let owner: String
        let actions: [QueuedAction]
    }

    let url: URL
    let owner: String

    init(url: URL, owner: String) {
        self.url = url
        self.owner = owner
    }

    init(owner: String) {
        self.init(url: FileQueueStore.fileURL(owner: owner), owner: owner)
    }

    static func fileURL(owner: String) -> URL {
        let base: URL = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSTemporaryDirectory())
        let digest: SHA256.Digest = SHA256.hash(data: Data(owner.utf8))
        let name: String = digest.prefix(12).map { (byte: UInt8) -> String in String(format: "%02x", byte) }.joined()
        return base.appendingPathComponent("dozor-queue-" + name + ".json")
    }

    func load() -> [QueuedAction] {
        guard let data: Data = try? Data(contentsOf: url) else { return [] }
        let decoder: JSONDecoder = JSONDecoder()
        decoder.dateDecodingStrategy = .secondsSince1970
        guard let payload: Payload = try? decoder.decode(Payload.self, from: data), payload.owner == owner else { return [] }
        return payload.actions
    }

    func save(_ actions: [QueuedAction]) {
        let encoder: JSONEncoder = JSONEncoder()
        encoder.dateEncodingStrategy = .secondsSince1970
        guard let data: Data = try? encoder.encode(Payload(owner: owner, actions: actions)) else { return }
        let directory: URL = url.deletingLastPathComponent()
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        do {
            try data.write(to: url, options: FileQueueStore.writeOptions)
        } catch {
            return
        }
        var values: URLResourceValues = URLResourceValues()
        values.isExcludedFromBackup = true
        var target: URL = url
        try? target.setResourceValues(values)
    }

    /// Removes the file only if it is this owner's (a file of another owner is not ours to delete or read).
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
    /// The actions that were sent (the screens use them, for example to reload an incident after its queued note went out).
    var sentActions: [QueuedAction] = []
}

/// FIFO queue of offline actions. Bounded; an action keeps its key for its whole life; the order is kept
/// (a flush stops at the first action that cannot be sent right now). Once `close()` was called (the session ended)
/// it never writes again, so a late remove or enqueue cannot bring a finished session's actions back.
actor OfflineActionQueue {
    static let defaultCapacity: Int = 50
    /// An action that failed this many times in a retryable way is dropped (with a notice) so it cannot block the queue forever.
    static let maxAttempts: Int = 10
    /// Timeouts while the network path is usable count toward this more generous cap (a server that never answers).
    static let maxTimeouts: Int = 20
    /// An action older than this is dropped (with a notice): it describes a moment that is long gone.
    static let maxAge: TimeInterval = 24 * 3600

    private let store: QueueStoring
    private let capacity: Int
    private let attemptLimit: Int
    private let timeoutLimit: Int
    private let maxAge: TimeInterval
    private var actions: [QueuedAction]
    private var isFlushing: Bool = false
    private var isClosed: Bool = false

    init(store: QueueStoring, capacity: Int = OfflineActionQueue.defaultCapacity, attemptLimit: Int = OfflineActionQueue.maxAttempts, timeoutLimit: Int = OfflineActionQueue.maxTimeouts, maxAge: TimeInterval = OfflineActionQueue.maxAge) {
        self.maxAge = maxAge
        self.timeoutLimit = max(1, timeoutLimit)
        self.store = store
        self.capacity = max(1, capacity)
        self.attemptLimit = max(1, attemptLimit)
        // A damaged or oversized file is cut to the bound; the oldest actions win (they were taken first).
        self.actions = Array(store.load().prefix(max(1, capacity)))
    }

    var pending: [QueuedAction] { return actions }
    var count: Int { return actions.count }

    /// Adds an action. `key` is the Idempotency-Key the action was first tried with (online attempt), or nil for a new one.
    /// An action with a key that is already queued is returned as is; ack and resolve of an incident that already has one queued
    /// are the same action. Notes and escalations are never merged: two identical notes are two notes, a manual escalation
    /// can be repeated (Q-40).
    @discardableResult
    func enqueue(kind: QueuedActionKind, incidentID: String, noteText: String? = nil, key: String? = nil, expectLevel: Int? = nil, now: Date = Date()) throws -> QueuedAction {
        guard !isClosed else { throw OfflineQueueError.closed }
        var text: String? = nil
        if kind == .note {
            let trimmed: String = (noteText ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { throw OfflineQueueError.emptyNote }
            guard trimmed.count <= IncidentLimits.maxNoteLength else { throw OfflineQueueError.noteTooLong }
            text = trimmed
        }
        if let key: String = key, let existing: QueuedAction = actions.first(where: { $0.id == key }) {
            return existing
        }
        if kind == .ack || kind == .resolve, let existing: QueuedAction = actions.first(where: { $0.kind == kind && $0.incidentID == incidentID }) {
            return existing
        }
        guard actions.count < capacity else { throw OfflineQueueError.full }
        let action: QueuedAction = QueuedAction(id: key ?? UUID().uuidString, kind: kind, incidentID: incidentID, noteText: text, createdAt: now, expectLevel: kind == .escalate ? expectLevel : nil)
        actions.append(action)
        store.save(actions)
        return action
    }

    /// Sends the queued actions in order through `send` (which must use `action.id` as the Idempotency-Key).
    /// Only one flush runs at a time; a second call returns at once.
    func flush(now: Date = Date(), countsTimeouts: Bool = false, send: @Sendable (QueuedAction) async throws -> Void) async -> QueueFlushResult {
        var result: QueueFlushResult = QueueFlushResult()
        guard !isFlushing, !isClosed else {
            result.remaining = actions.count
            return result
        }
        isFlushing = true
        defer { isFlushing = false }
        while !isClosed, let next: QueuedAction = actions.first {
            if now.timeIntervalSince(next.createdAt) > maxAge {
                result.rejected.append(next)
                remove(next.id)
                continue
            }
            do {
                try await send(next)
                result.sent += 1
                result.sentActions.append(next)
                remove(next.id)
            } catch let error as APIError {
                if error == .unauthenticated || error == .cancelled { break }
                if error.isRetryable {
                    // Offline, timeout and transport errors never use attempts up: the phone may stay offline for days.
                    if (error.isServerSideRetryable || (countsTimeouts && error == .timeout)) && registerFailure(next.id, limit: error == .timeout ? timeoutLimit : attemptLimit) {
                        result.rejected.append(next)
                        remove(next.id)
                        continue
                    }
                    break
                }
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

    /// Counts a failure the server really answered (5xx, 408, 429); true when the action reached the attempt limit and must be dropped.
    private func registerFailure(_ id: String, limit: Int) -> Bool {
        guard !isClosed, let position: Int = actions.firstIndex(where: { $0.id == id }) else { return false }
        actions[position].attempts += 1
        if actions[position].attempts >= limit { return true }
        store.save(actions)
        return false
    }

    private func remove(_ id: String) {
        guard !isClosed else { return }
        actions.removeAll(where: { $0.id == id })
        store.save(actions)
    }

    /// The session ended: drops everything and refuses every later write.
    func close() {
        isClosed = true
        actions = []
        store.clear()
    }
}

extension DozorSource {
    /// Sends a queued action with its own key through the typed calls (the fake source, tests).
    func performQueued(_ action: QueuedAction) async throws {
        switch action.kind {
        case .ack:
            _ = try await ackIncident(id: action.incidentID, source: .ios, idempotencyKey: action.id)
        case .escalate:
            _ = try await escalateIncident(id: action.incidentID, expectLevel: action.expectLevel, idempotencyKey: action.id)
        case .resolve:
            _ = try await resolveIncident(id: action.incidentID, idempotencyKey: action.id)
        case .note:
            _ = try await noteIncident(id: action.incidentID, text: action.noteText ?? "", idempotencyKey: action.id)
        }
    }
}
