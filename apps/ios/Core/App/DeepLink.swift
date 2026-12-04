import Foundation
import SwiftUI

/// The tabs of the main bar, in the order of the tab bar.
enum AppTab: Hashable {
    case incidents
    case services
    case onCall
    case profile
}

/// A place in the app that a `dozor://` link or a handoff activity points to.
enum DeepLink: Equatable {
    case tab(AppTab)
    case incident(id: String)
}

/// Pure parsing of the entry points. Anything unknown or malformed gives nil (the caller ignores it, nothing is logged).
///
/// Formats (emitted by Widgets/ and Watch/):
/// - `dozor://incidents`, `dozor://services`, `dozor://oncall` (widget links)
/// - `dozor://incidents/<id>` (additive: a specific incident)
/// - activity `dev.dozor.incident` with `userInfo["incident_id"]: String` (watch handoff)
enum DeepLinkParser {
    static let scheme: String = "dozor"
    static let incidentActivityType: String = "dev.dozor.incident"
    static let incidentIDKey: String = "incident_id"
    private static let maxIDLength: Int = 128

    static func parse(url: URL) -> DeepLink? {
        guard url.scheme?.lowercased() == scheme else { return nil }
        guard let host: String = url.host?.lowercased(), !host.isEmpty else { return nil }
        let parts: [String] = url.pathComponents.filter { (part: String) -> Bool in part != "/" }
        switch host {
        case "incidents":
            if parts.isEmpty { return .tab(.incidents) }
            if parts.count == 1, let id: String = validID(parts[0]) { return .incident(id: id) }
            return nil
        case "services":
            return parts.isEmpty ? .tab(.services) : nil
        case "oncall":
            return parts.isEmpty ? .tab(.onCall) : nil
        default:
            return nil
        }
    }

    static func parse(activityType: String, userInfo: [AnyHashable: Any]?) -> DeepLink? {
        guard activityType == incidentActivityType else { return nil }
        guard let raw: String = userInfo?[incidentIDKey] as? String, let id: String = validID(raw) else { return nil }
        return .incident(id: id)
    }

    /// An id is a short token of letters, digits, "-" and "_" (no path tricks, no whitespace).
    static func validID(_ raw: String) -> String? {
        guard !raw.isEmpty, raw.count <= maxIDLength else { return nil }
        let allowed: Set<Character> = Set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_")
        for ch: Character in raw where !allowed.contains(ch) { return nil }
        return raw
    }
}

/// Holds the last requested target. While the user is signed out the target just stays here and is opened by
/// MainTabView after sign-in (decision: remember, do not ignore). A newer link replaces an older one.
@MainActor
final class DeepLinkRouter: ObservableObject {
    /// A remembered target older than this is dropped (it must not open for someone who signs in much later).
    static let maxAge: TimeInterval = 600

    @Published var pending: DeepLink? = nil
    private var receivedAt: Date = Date.distantPast
    private let now: () -> Date

    init(now: @escaping () -> Date = { Date() }) {
        self.now = now
    }

    func handle(url: URL) {
        if let link: DeepLink = DeepLinkParser.parse(url: url) { set(link) }
    }

    func handle(activity: NSUserActivity) {
        if let link: DeepLink = DeepLinkParser.parse(activityType: activity.activityType, userInfo: activity.userInfo) {
            set(link)
        }
    }

    private func set(_ link: DeepLink) {
        receivedAt = now()
        pending = link
    }

    func clear() {
        pending = nil
    }

    /// Returns the target once and clears it; an expired target is dropped.
    func consume() -> DeepLink? {
        let link: DeepLink? = pending
        pending = nil
        guard let found: DeepLink = link, now().timeIntervalSince(receivedAt) <= DeepLinkRouter.maxAge else { return nil }
        return found
    }

    /// True when the signed-in user id (nil = signed out) goes from a user to nobody or to another user.
    static func shouldClear(oldUserID: String?, newUserID: String?) -> Bool {
        guard let old: String = oldUserID else { return false }
        return old != newUserID
    }
}

/// Sheet item for a specific incident.
struct IncidentRoute: Identifiable, Equatable {
    let id: String
}
