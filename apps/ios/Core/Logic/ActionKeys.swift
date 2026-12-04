import Foundation

/// One Idempotency-Key per logical action (POST only). The key stays after a failure that may be retried unchanged
/// (no network, timeout, 5xx, 408, 429, an unreadable answer) and goes away after success or a definite 4xx.
@MainActor
final class ActionKeys {
    private var keys: [String: String] = [:]
    private let make: @Sendable () -> String

    init(make: @escaping @Sendable () -> String = { UUID().uuidString }) {
        self.make = make
    }

    /// The key of this action: the same one until `settle` says the action is over.
    func key(for action: String) -> String {
        if let existing: String = keys[action] { return existing }
        let created: String = make()
        keys[action] = created
        return created
    }

    func hasKey(for action: String) -> Bool {
        return keys[action] != nil
    }

    /// `error` nil = success. An unreadable answer keeps the key: the action may well have been applied.
    func settle(_ action: String, error: Error?) {
        guard let failure: Error = error else {
            keys[action] = nil
            return
        }
        if let api: APIError = failure as? APIError {
            // A 409 `idempotency_in_progress` means the first try is still running: the outcome is unknown, so the key stays
            // (a new key would create a second window or swap request).
            if api.isDefiniteClientError && api.code != "idempotency_in_progress" { keys[action] = nil }
        }
    }

    /// The input of the action changed: the next try is a different action.
    func discard(_ action: String) {
        keys[action] = nil
    }
}
