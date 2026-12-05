import ActivityKit
import Foundation
import UIKit

extension IncidentActivityAttributes.ContentState {
    init(incident: Incident) {
        self.init(status: incident.status.rawValue, escalateAt: incident.escalateAt?.timeIntervalSince1970, escalationLevel: incident.escalationLevel)
    }

    /// A push that carries an action token is sent for an incident that still asks for action (T-054: recoveries and resolved
    /// incidents get none), so it reads as `triggered`. Without a token the push says nothing about the state: nil.
    init?(push: IncidentPush) {
        guard push.isActionable else { return nil }
        self.init(status: IncidentStatus.triggered.rawValue, escalateAt: push.escalateAt?.timeIntervalSince1970, escalationLevel: push.escalationLevel)
    }
}

extension IncidentActivityAttributes {
    init(push: IncidentPush) {
        self.init(incidentID: push.incidentID, number: push.number, title: push.title, critical: push.severity == .critical)
    }
}

/// The app side of the incident Live Activity (M9). Starts happen only in the foreground (iOS refuses them in the background):
/// a push shown while the app is open, or the tap on a notification (started when the app becomes active). Updates and ends
/// also run in the background, after a notification action. A list refresh only updates and ends, it never starts one.
///
/// Without remote updates the app keeps the activities honest itself: every loaded list, every action answer, a push without an
/// action token (nothing left to act on) and, when the app becomes active, a fetch of up to 3 running incidents that are not in
/// the loaded list. Remote updates (push type `liveactivity`) and push-to-start are T-313: `pushType` is nil.
@MainActor
final class IncidentLiveActivities {
    static let shared: IncidentLiveActivities = IncidentLiveActivities()

    /// A start that had to wait for the app to become active, with the time it was asked.
    private var pending: (attributes: IncidentActivityAttributes, state: IncidentActivityAttributes.ContentState, at: Date)?
    private var activeObserver: NSObjectProtocol?
    /// A pending start older than this is dropped: the tap that asked for it is long gone.
    static let pendingMaxAge: TimeInterval = 60

    private init() {}

    /// Called once at launch (DozorAppDelegate).
    func install() {
        guard activeObserver == nil else { return }
        activeObserver = NotificationCenter.default.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { _ in
            MainActor.assumeIsolated {
                IncidentLiveActivities.shared.startPending()
            }
        }
    }

    private static var running: [Activity<IncidentActivityAttributes>] {
        return Activity<IncidentActivityAttributes>.activities.filter { (activity: Activity<IncidentActivityAttributes>) -> Bool in
            activity.activityState == .active || activity.activityState == .stale
        }
    }

    /// Ids are compared in lower case: the push parser stores them so, the API answers so.
    private static func activity(for incidentID: String) -> Activity<IncidentActivityAttributes>? {
        let id: String = incidentID.lowercased()
        return running.first(where: { (activity: Activity<IncidentActivityAttributes>) -> Bool in activity.attributes.incidentID == id })
    }

    /// A push for the incident: start (when allowed) or update its activity. A push without an action token means there is
    /// nothing left to act on (recovery, resolved): its activity ends.
    func handle(push: IncidentPush) {
        guard let state: IncidentActivityAttributes.ContentState = IncidentActivityAttributes.ContentState(push: push) else {
            end(incidentID: push.incidentID)
            return
        }
        let attributes: IncidentActivityAttributes = IncidentActivityAttributes(push: push)
        let now: Date = Date()
        let active: Bool = UIApplication.shared.applicationState == .active
        let existing: IncidentActivityAttributes.ContentState? = IncidentLiveActivities.activity(for: push.incidentID)?.content.state
        if !active && existing == nil {
            // The tap on a notification arrives before the app is active: start when it is.
            pending = (attributes: attributes, state: state, at: now)
            return
        }
        let decision: IncidentActivityDecision = IncidentActivityLogic.decide(existing: existing, incoming: state, critical: attributes.critical, mayStart: active, now: now)
        apply(decision, attributes: attributes)
    }

    /// The incident as the server answered an action: update or end, never start.
    func apply(incident: Incident) {
        guard let activity: Activity<IncidentActivityAttributes> = IncidentLiveActivities.activity(for: incident.id) else { return }
        let state: IncidentActivityAttributes.ContentState = IncidentActivityAttributes.ContentState(incident: incident)
        let decision: IncidentActivityDecision = IncidentActivityLogic.decide(existing: activity.content.state, incoming: state, critical: activity.attributes.critical, mayStart: false, now: Date())
        apply(decision, attributes: activity.attributes)
    }

    /// The list as the server sent it (not the optimistic queued state): running activities follow it. Incidents not in the list are left alone
    /// (the list is paged; an activity ends by itself after 8 hours at the latest).
    func sync(with incidents: [Incident]) {
        for activity: Activity<IncidentActivityAttributes> in IncidentLiveActivities.running {
            if let incident: Incident = incidents.first(where: { (item: Incident) -> Bool in item.id.lowercased() == activity.attributes.incidentID }) {
                apply(incident: incident)
            }
        }
    }

    /// The app became active: running activities whose incident is not in the loaded list (at most
    /// `IncidentActivityLogic.maxFetches`) are read one by one. Taken or resolved ones end; an incident the server no longer shows
    /// to this person (404, 403) ends too. Other failures leave the activity as it is.
    func reconcile(loaded: [Incident], fetch: @escaping (String) async throws -> Incident) async {
        let running: [String] = IncidentLiveActivities.running.map { (activity: Activity<IncidentActivityAttributes>) -> String in activity.attributes.incidentID }
        let known: Set<String> = Set(loaded.map { (item: Incident) -> String in item.id.lowercased() })
        for id: String in IncidentActivityLogic.idsToFetch(running: running, loaded: known) {
            do {
                apply(incident: try await fetch(id))
            } catch let error as APIError {
                if case .server(let status, _, _, _) = error, status == 404 || status == 403 { end(incidentID: id) }
            } catch {
                continue
            }
        }
    }

    /// Ends the incident's activity at once (no final state known).
    func end(incidentID: String) {
        guard let activity: Activity<IncidentActivityAttributes> = IncidentLiveActivities.activity(for: incidentID) else { return }
        Task { await activity.end(nil, dismissalPolicy: .immediate) }
    }

    /// The action was taken but the answer could not be read: end the activity as taken.
    func endAsTaken(incidentID: String) {
        guard let activity: Activity<IncidentActivityAttributes> = IncidentLiveActivities.activity(for: incidentID) else { return }
        var state: IncidentActivityAttributes.ContentState = activity.content.state
        state.status = IncidentStatus.acknowledged.rawValue
        state.escalateAt = nil
        apply(.end(state, immediately: false), attributes: activity.attributes)
    }

    /// Sign-out or another account: nothing of the previous person stays on the lock screen.
    func endAll() {
        pending = nil
        for activity: Activity<IncidentActivityAttributes> in Activity<IncidentActivityAttributes>.activities {
            Task { await activity.end(nil, dismissalPolicy: .immediate) }
        }
    }

    private func startPending() {
        guard let waiting = pending else { return }
        pending = nil
        let now: Date = Date()
        guard now.timeIntervalSince(waiting.at) <= IncidentLiveActivities.pendingMaxAge else { return }
        let existing: IncidentActivityAttributes.ContentState? = IncidentLiveActivities.activity(for: waiting.attributes.incidentID)?.content.state
        let decision: IncidentActivityDecision = IncidentActivityLogic.decide(existing: existing, incoming: waiting.state, critical: waiting.attributes.critical, mayStart: true, now: now)
        apply(decision, attributes: waiting.attributes)
    }

    private func content(_ state: IncidentActivityAttributes.ContentState, critical: Bool) -> ActivityContent<IncidentActivityAttributes.ContentState> {
        return ActivityContent(state: state, staleDate: IncidentActivityLogic.staleDate(state, now: Date()), relevanceScore: critical ? 100 : 50)
    }

    private func apply(_ decision: IncidentActivityDecision, attributes: IncidentActivityAttributes) {
        switch decision {
        case .none:
            return
        case .start(let state):
            start(attributes: attributes, state: state)
        case .update(let state):
            guard let activity: Activity<IncidentActivityAttributes> = IncidentLiveActivities.activity(for: attributes.incidentID) else { return }
            let next: ActivityContent<IncidentActivityAttributes.ContentState> = content(state, critical: attributes.critical)
            Task { await activity.update(next) }
        case .end(let state, let immediately):
            guard let activity: Activity<IncidentActivityAttributes> = IncidentLiveActivities.activity(for: attributes.incidentID) else { return }
            let last: ActivityContent<IncidentActivityAttributes.ContentState> = ActivityContent(state: state, staleDate: nil)
            let policy: ActivityUIDismissalPolicy = immediately ? .immediate : .after(Date().addingTimeInterval(IncidentActivityLogic.takenLinger))
            Task { await activity.end(last, dismissalPolicy: policy) }
        }
    }

    private func start(attributes: IncidentActivityAttributes, state: IncidentActivityAttributes.ContentState) {
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { return }
        let ids: [String] = IncidentLiveActivities.running.map { (activity: Activity<IncidentActivityAttributes>) -> String in activity.attributes.incidentID }
        for id: String in IncidentActivityLogic.overflow(running: ids, adding: attributes.incidentID) {
            if let old: Activity<IncidentActivityAttributes> = IncidentLiveActivities.activity(for: id) {
                Task { await old.end(nil, dismissalPolicy: .immediate) }
            }
        }
        // Refused when the user turned Live Activities off or the system limit is reached: the notification still works.
        _ = try? Activity<IncidentActivityAttributes>.request(attributes: attributes, content: content(state, critical: attributes.critical), pushType: nil)
    }
}
