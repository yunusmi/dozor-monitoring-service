import Foundation
import UIKit
import UserNotifications

extension Notification.Name {
    /// A push arrived while the app was open, or a notification action changed an incident: the incident list refreshes.
    /// userInfo[PushNotificationCoordinator.incidentIDKey]: String.
    static let dozorIncidentPushChanged = Notification.Name("dev.dozor.incidentPushChanged")
    /// The M8 test alert was shown in the foreground or opened.
    static let dozorTestAlertSeen = Notification.Name("dev.dozor.testAlertSeen")
}

/// The notification centre delegate of the app: shows pushes in the foreground, opens an incident on a tap, runs Ack / Escalate /
/// Snooze in the background (no app on screen, also from the lock screen) and tells the user how an action ended.
///
/// Set as delegate in `application(_:didFinishLaunchingWithOptions:)` (DozorAppDelegate): iOS delivers the action of a background
/// launch right after it, before any scene or view exists.
final class PushNotificationCoordinator: NSObject, UNUserNotificationCenterDelegate, @unchecked Sendable {
    static let shared: PushNotificationCoordinator = PushNotificationCoordinator(
        performer: PushActionPerformer(transport: URLSessionTransport.shared, lookup: { () async -> PushActionContext in
            if PushSessionResolver.isDemo { return PushActionContext(session: .signedOut, registered: nil) }
            return await MainActor.run { PushSessionResolver.liveContext() }
        })
    )

    static let incidentIDKey: String = "incident_id"
    /// Marks the app's own local notifications (results of an action), so they never start a Live Activity.
    static let noticeKey: String = "dozor_notice"

    let performer: PushActionPerformer

    @MainActor private weak var router: DeepLinkRouter?
    /// An incident tapped before the router existed (cold start from a notification).
    @MainActor private var pendingOpen: String?

    init(performer: PushActionPerformer) {
        self.performer = performer
        super.init()
    }

    /// Delegate and categories. Called at every launch: the action titles follow the app language.
    @MainActor
    func install() {
        let center: UNUserNotificationCenter = UNUserNotificationCenter.current()
        center.delegate = self
        center.setNotificationCategories([PushCategories.incidentCategory()])
    }

    /// The app's deep link router; an incident tapped before it existed is opened now.
    @MainActor
    func attach(router newRouter: DeepLinkRouter) {
        router = newRouter
        if let id: String = pendingOpen {
            pendingOpen = nil
            open(incidentID: id)
        }
    }

    @MainActor
    private func open(incidentID: String) {
        guard let url: URL = URL(string: "dozor://incidents/" + incidentID) else { return }
        guard let current: DeepLinkRouter = router else {
            pendingOpen = incidentID
            return
        }
        current.handle(url: url)
    }

    /// The notification belongs to the account this phone is registered for now (see `PushOwnerGuard`). A page of a previous
    /// account may still open the app, but it never starts a Live Activity.
    @MainActor
    private func isForCurrentAccount(deliveredAt: Date) -> Bool {
        let context: PushActionContext = PushSessionResolver.liveContext()
        guard case .signedIn(_, _, let owner) = context.session else { return false }
        return PushOwnerGuard.allows(currentOwner: owner, registered: context.registered, deliveredAt: deliveredAt)
    }

    /// Sign-out, another account or another server: nothing of the previous session stays in Notification Centre, including
    /// the retry notices (they carry its tokens and Idempotency-Keys).
    @MainActor
    static func clearForSessionChange() {
        let center: UNUserNotificationCenter = UNUserNotificationCenter.current()
        center.removeAllDeliveredNotifications()
        center.removeAllPendingNotificationRequests()
    }

    @MainActor
    private func announceChange(incidentID: String) {
        NotificationCenter.default.post(name: .dozorIncidentPushChanged, object: nil, userInfo: [PushNotificationCoordinator.incidentIDKey: incidentID])
    }

    // MARK: UNUserNotificationCenterDelegate

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        let userInfo: [AnyHashable: Any] = notification.request.content.userInfo
        if PushTestAlert.isTest(userInfo) {
            Task { @MainActor in NotificationCenter.default.post(name: .dozorTestAlertSeen, object: nil) }
            completionHandler([.banner, .list, .sound])
            return
        }
        if let push: IncidentPush = PushPayloadParser.parse(userInfo) {
            let isNotice: Bool = userInfo[PushNotificationCoordinator.noticeKey] != nil
            let deliveredAt: Date = notification.date
            Task { @MainActor in
                if !isNotice && self.isForCurrentAccount(deliveredAt: deliveredAt) { IncidentLiveActivities.shared.handle(push: push) }
                self.announceChange(incidentID: push.incidentID)
            }
        }
        // Shown also while the app is open: B1 comes up from the refresh, the banner and the sound make sure it is noticed.
        completionHandler([.banner, .list, .sound, .badge])
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        // Everything needed is read here, before any hop: the response object stays on this thread.
        let userInfo: [AnyHashable: Any] = response.notification.request.content.userInfo
        let actionID: String = response.actionIdentifier
        let deliveredAt: Date = response.notification.date
        if PushTestAlert.isTest(userInfo) {
            Task { @MainActor in
                NotificationCenter.default.post(name: .dozorTestAlertSeen, object: nil)
                completionHandler()
            }
            return
        }
        guard let push: IncidentPush = PushPayloadParser.parse(userInfo) else {
            completionHandler()
            return
        }
        if actionID == UNNotificationDefaultActionIdentifier {
            let isNotice: Bool = userInfo[PushNotificationCoordinator.noticeKey] != nil
            Task { @MainActor in
                self.open(incidentID: push.incidentID)
                if !isNotice && self.isForCurrentAccount(deliveredAt: deliveredAt) { IncidentLiveActivities.shared.handle(push: push) }
                completionHandler()
            }
            return
        }
        guard let action: PushAction = PushAction(rawValue: actionID) else {
            // Dismiss or an unknown action of a newer server: nothing to do.
            completionHandler()
            return
        }
        let key: String = PushActionKeys.key(userInfo: userInfo, action: action)
        let block: [String: String] = PushNoticeContent.stringBlock(userInfo)
        let performer: PushActionPerformer = self.performer
        Task {
            let outcome: PushActionOutcome = await performer.perform(action, push: push, deliveredAt: deliveredAt, idempotencyKey: key)
            await self.finish(action: action, push: push, outcome: outcome, key: key, block: block)
            completionHandler()
        }
    }

    // MARK: after an action

    @MainActor
    private func finish(action: PushAction, push: IncidentPush, outcome: PushActionOutcome, key: String, block: [String: String]) async {
        if case .done(let incident) = outcome {
            if let answer: Incident = incident {
                IncidentLiveActivities.shared.apply(incident: answer)
            } else if action == .ack {
                IncidentLiveActivities.shared.endAsTaken(incidentID: push.incidentID)
            }
            let settled: Bool = action == .ack || (incident.map { (item: Incident) -> Bool in item.status != .triggered } ?? false)
            if settled { await removeDelivered(incidentID: push.incidentID) }
            announceChange(incidentID: push.incidentID)
        }
        guard let notice: PushNotice = PushNoticeLogic.notice(for: outcome, action: action, push: push) else { return }
        let content: UNMutableNotificationContent = PushNoticeContent.make(notice, action: action, push: push, key: key, block: block)
        let request: UNNotificationRequest = UNNotificationRequest(identifier: PushNoticeContent.identifier(push), content: content, trigger: nil)
        try? await UNUserNotificationCenter.current().add(request)
    }

    /// The incident is taken: its other notifications (repeats, escalations) leave the lock screen.
    @MainActor
    private func removeDelivered(incidentID: String) async {
        let center: UNUserNotificationCenter = UNUserNotificationCenter.current()
        let delivered: [UNNotification] = await center.deliveredNotifications()
        let ids: [String] = delivered.compactMap { (item: UNNotification) -> String? in
            PushPayloadParser.parse(item.request.content.userInfo)?.incidentID == incidentID ? item.request.identifier : nil
        }
        if !ids.isEmpty { center.removeDeliveredNotifications(withIdentifiers: ids) }
    }
}

/// The local notification that reports how an action ended.
enum PushNoticeContent {
    /// One notice per incident: a newer one replaces the older.
    static func identifier(_ push: IncidentPush) -> String {
        return "dozor.notice." + push.incidentID
    }

    /// The `dozor` block as strings (every PushData value is one); anything else is left out.
    static func stringBlock(_ userInfo: [AnyHashable: Any]) -> [String: String] {
        guard let block: [String: Any] = userInfo[PushPayloadParser.blockKey] as? [String: Any] else { return [:] }
        var out: [String: String] = [:]
        for (key, value) in block {
            if let text: String = value as? String { out[key] = text }
        }
        return out
    }

    /// The user info of a notice: the push data (the token only when the notice offers a retry), the retry key of the action.
    static func userInfo(_ notice: PushNotice, action: PushAction, key: String, block: [String: String]) -> [AnyHashable: Any] {
        var data: [String: String] = block
        if !notice.keepsToken { data.removeValue(forKey: "action_token") }
        var info: [AnyHashable: Any] = [PushPayloadParser.blockKey: data, PushNotificationCoordinator.noticeKey: true]
        if notice.offersRetry { info[PushActionKeys.retryKey] = [action.rawValue: key] }
        return info
    }

    static func make(_ notice: PushNotice, action: PushAction, push: IncidentPush, key: String, block: [String: String]) -> UNMutableNotificationContent {
        let content: UNMutableNotificationContent = UNMutableNotificationContent()
        content.title = notice.title
        content.body = notice.body
        content.threadIdentifier = push.incidentID
        content.userInfo = userInfo(notice, action: action, key: key, block: block)
        if notice.offersRetry { content.categoryIdentifier = PushCategories.incident }
        switch notice.kind {
        case .confirmation:
            // Quiet: no sound, no light-up; it is there when the person looks.
            content.interruptionLevel = .passive
        case .failure:
            content.interruptionLevel = .timeSensitive
            content.sound = .default
        }
        return content
    }
}
