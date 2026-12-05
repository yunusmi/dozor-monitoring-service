import Foundation
import UserNotifications

/// The actions of the `INCIDENT` category (contracts/push `PUSH_ACTIONS`). The raw value is the action identifier.
enum PushAction: String, CaseIterable, Equatable, Sendable {
    case ack = "ACK"
    case escalate = "ESCALATE"
    case snooze = "SNOOZE"
}

/// The notification categories the app registers at every launch.
enum PushCategories {
    /// contracts/push `PUSH_CATEGORY`: the server sets it only on a push that carries an action token.
    static let incident: String = "INCIDENT"
    /// "Отложить 10 мин" (M9, B1).
    static let snoozeMinutes: Int = 10

    /// None of the actions brings the app to the foreground: iOS runs them in the background, also from the lock screen (M9).
    /// None asks to unlock either: at night "Беру" must be one tap. The one-time token limits what a tap can do.
    static func incidentCategory() -> UNNotificationCategory {
        let ack: UNNotificationAction = UNNotificationAction(
            identifier: PushAction.ack.rawValue,
            title: PushText.string("push.action.ack"),
            options: [],
            icon: UNNotificationActionIcon(systemImageName: "checkmark")
        )
        let escalate: UNNotificationAction = UNNotificationAction(
            identifier: PushAction.escalate.rawValue,
            title: PushText.string("push.action.escalate"),
            options: [],
            icon: UNNotificationActionIcon(systemImageName: "arrow.up.to.line")
        )
        let snooze: UNNotificationAction = UNNotificationAction(
            identifier: PushAction.snooze.rawValue,
            title: PushText.format("push.action.snooze", snoozeMinutes),
            options: [],
            icon: UNNotificationActionIcon(systemImageName: "bell.slash")
        )
        return UNNotificationCategory(
            identifier: incident,
            actions: [ack, escalate, snooze],
            intentIdentifiers: [],
            hiddenPreviewsBodyPlaceholder: PushText.string("push.hiddenPreview"),
            options: []
        )
    }
}

/// One incident call of a notification action, before a credential is chosen.
struct PushActionRequest: Equatable, Sendable {
    let action: PushAction
    let path: String
    /// JSON body; nil for an escalation without a known level (the endpoint then behaves as before T-232).
    let body: Data?
}

/// Pure mapping of an action to its call (contracts/incidents): ack `{source: ios}`, escalate `{expect_level}` when the push
/// carried the level, snooze `{minutes: 10}`.
enum PushActionMapper {
    static func request(for action: PushAction, push: IncidentPush) -> PushActionRequest {
        let encoder: JSONEncoder = JSONEncoder()
        switch action {
        case .ack:
            let body: Data? = try? encoder.encode(AckRequest(source: ActionSource.ios.rawValue))
            return PushActionRequest(action: action, path: HTTPDozorSource.incidentPath(push.incidentID, "/ack"), body: body)
        case .escalate:
            let body: Data? = push.escalationLevel.flatMap { (level: Int) -> Data? in try? encoder.encode(EscalateRequest(expectLevel: level)) }
            return PushActionRequest(action: action, path: HTTPDozorSource.incidentPath(push.incidentID, "/escalate"), body: body)
        case .snooze:
            let body: Data? = try? encoder.encode(SnoozeRequest(minutes: PushCategories.snoozeMinutes))
            return PushActionRequest(action: action, path: HTTPDozorSource.incidentPath(push.incidentID, "/snooze"), body: body)
        }
    }
}

/// How a notification action ended.
enum PushActionOutcome: Equatable, Sendable {
    /// The server applied it. The incident of the answer, if it could be read.
    case done(Incident?)
    /// No usable credential: the token was refused (used, expired, another incident) or absent, and there is no session.
    /// Also when this phone is signed out (the app never acts for someone who left it), and when the notification belongs to
    /// another account or server than the one the phone is registered for now (`PushOwnerGuard`).
    case signInNeeded
    /// The server refused it for good (409 the incident moved on, 403, 404, ...). The token, if sent, is used up.
    case refused(APIError)
    /// No answer that settles it (no network, timeout, 5xx, 429). It may or may not have been applied; a retry with the same
    /// Idempotency-Key is safe.
    case notSent(APIError)
    /// The session cannot be read yet (the phone has not been unlocked since it started): nothing is sent.
    case unavailable
}

/// What the user is told after an action ran in the background. Pure: the coordinator turns it into a local notification.
struct PushNotice: Equatable, Sendable {
    enum Kind: Equatable, Sendable {
        /// A quiet confirmation ("INC-147: вы взяли").
        case confirmation
        /// The action did not go through.
        case failure
    }

    let kind: Kind
    let title: String
    let body: String
    /// The notice offers the actions again (category INCIDENT with the same push data and the same Idempotency-Key).
    let offersRetry: Bool
    /// The action token is copied into the notice for the retry. Only after `notSent`: if the first try did reach the server, the
    /// token is used up, the server refuses it and the session takes over with the same Idempotency-Key.
    let keepsToken: Bool
}

enum PushNoticeLogic {
    static func notice(for outcome: PushActionOutcome, action: PushAction, push: IncidentPush) -> PushNotice? {
        let number: String = push.displayNumber
        switch outcome {
        case .done:
            let body: String
            switch action {
            case .ack: body = PushText.string("push.done.ack")
            case .escalate: body = PushText.string("push.done.escalate")
            case .snooze: body = PushText.format("push.done.snooze", PushCategories.snoozeMinutes)
            }
            return PushNotice(kind: .confirmation, title: number, body: body, offersRetry: false, keepsToken: false)
        case .signInNeeded:
            return PushNotice(kind: .failure, title: failedTitle(action, number), body: PushText.string("push.failed.signIn"), offersRetry: false, keepsToken: false)
        case .unavailable:
            return PushNotice(kind: .failure, title: failedTitle(action, number), body: PushText.string("push.failed.locked"), offersRetry: false, keepsToken: false)
        case .refused(let error):
            return PushNotice(kind: .failure, title: failedTitle(action, number), body: L10n.string(error.messageKey), offersRetry: false, keepsToken: false)
        case .notSent(let error):
            // The request may have reached the server and used the token: the retry goes with the same key; if the token was
            // used, the server refuses it and the session takes over (the key makes the repeat a no-op).
            return PushNotice(
                kind: .failure,
                title: failedTitle(action, number),
                body: L10n.string(error.messageKey) + " " + PushText.string("push.failed.retryHint"),
                offersRetry: true,
                keepsToken: true
            )
        }
    }

    private static func failedTitle(_ action: PushAction, _ number: String) -> String {
        let name: String
        switch action {
        case .ack: name = PushText.string("push.action.ack")
        case .escalate: name = PushText.string("push.action.escalate")
        case .snooze: name = PushText.format("push.action.snooze", PushCategories.snoozeMinutes)
        }
        return PushText.format("push.failed.title", name, number)
    }
}

/// The Idempotency-Key of a notification action. A notice that offers a retry carries the key of the failed action, so the
/// retry is the same logical action; any other press gets a new key. The key is read only from the app's own notices
/// (marked `dozor_notice`): a remote push can never choose the key.
enum PushActionKeys {
    static let retryKey: String = "dozor_retry"
    /// The server's Idempotency-Key contract: 8 to 64 printable ASCII characters.
    static let minLength: Int = 8
    static let maxLength: Int = 64

    static func key(userInfo: [AnyHashable: Any], action: PushAction, make: () -> String = { UUID().uuidString }) -> String {
        guard (userInfo[PushNotificationCoordinator.noticeKey] as? Bool) == true,
              let keys: [String: Any] = userInfo[retryKey] as? [String: Any],
              let key: String = keys[action.rawValue] as? String,
              isValid(key) else {
            return make()
        }
        return key
    }

    static func isValid(_ key: String) -> Bool {
        let bytes: String.UTF8View = key.utf8
        guard bytes.count >= minLength, bytes.count <= maxLength else { return false }
        return bytes.allSatisfy { (byte: UInt8) -> Bool in byte >= 0x21 && byte <= 0x7E }
    }
}
