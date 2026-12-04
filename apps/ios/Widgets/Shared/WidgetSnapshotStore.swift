import Foundation
import CryptoKit
#if canImport(WidgetKit)
import WidgetKit
#endif

/// Widget data in the App Group container, shared by the app (writer) and the widget extension (reader).
///
/// It belongs to the session: `startSession` adopts the owner (data of another owner is wiped), `endSession` wipes everything,
/// and a write for anybody but the current owner is refused, so nothing of a signed-out account can reappear on the home screen.
/// An older answer never replaces a newer one (`updatedAt`). The owner is stored hashed: no server address or user id in the group.
final class WidgetSnapshotStore: @unchecked Sendable {
    /// Needs the App Group capability on the app and on the widget extension.
    static let appGroupID: String = "group.dev.dozor.app"

    static let shared: WidgetSnapshotStore = WidgetSnapshotStore(
        defaults: WidgetSnapshotStore.groupDefaults(),
        onChange: WidgetSnapshotStore.reloadWidgets
    )

    /// True when this process has the App Group (the entitlement is signed in). Without it the app and the widget
    /// extension each read their own private defaults and the widgets never see the app's data.
    static var isAppGroupAvailable: Bool {
        return FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: appGroupID) != nil
    }

    private static func groupDefaults() -> UserDefaults {
        #if DEBUG
        if !isAppGroupAvailable {
            // Not fatal (the app works without widgets), but loud: the entitlement is missing from this target.
            NSLog("Dozor widgets: App Group %@ is not available in this process; widget data is not shared.", appGroupID)
        }
        #endif
        return UserDefaults(suiteName: appGroupID) ?? UserDefaults.standard
    }

    enum Key {
        static let owner: String = "dozor.widget.owner"
        static let services: String = "dozor.widget.services"
        static let incidents: String = "dozor.widget.incidents"
        static let onCall: String = "dozor.widget.oncall"
    }

    private let defaults: UserDefaults
    private let onChange: () -> Void
    private let lock: NSLock = NSLock()

    init(defaults: UserDefaults, onChange: @escaping () -> Void = {}) {
        self.defaults = defaults
        self.onChange = onChange
    }

    /// Asks WidgetKit to redraw every placed widget from the stored data.
    static func reloadWidgets() {
        #if canImport(WidgetKit)
        WidgetCenter.shared.reloadAllTimelines()
        #endif
    }

    /// SHA-256 of the owner string, hex. The same owner always gives the same tag.
    static func ownerTag(_ owner: String) -> String {
        let digest: SHA256.Digest = SHA256.hash(data: Data(owner.utf8))
        return digest.map { (byte: UInt8) -> String in String(format: "%02x", byte) }.joined()
    }

    // MARK: session

    /// Signed in as `owner` (any stable per-account string, e.g. `QueueOwner.make(targetStorage:userID:)`).
    /// Returns true when the stored owner was another account or none (the old data was wiped).
    @discardableResult
    func startSession(owner: String) -> Bool {
        let tag: String = WidgetSnapshotStore.ownerTag(owner)
        lock.lock()
        let changed: Bool = defaults.string(forKey: Key.owner) != tag
        if changed {
            wipeLocked()
            defaults.set(tag, forKey: Key.owner)
        }
        lock.unlock()
        if changed { onChange() }
        return changed
    }

    /// Signed out or the session expired: everything goes.
    func endSession() {
        lock.lock()
        let hadData: Bool = defaults.object(forKey: Key.owner) != nil
            || defaults.object(forKey: Key.services) != nil
            || defaults.object(forKey: Key.incidents) != nil
            || defaults.object(forKey: Key.onCall) != nil
        wipeLocked()
        lock.unlock()
        if hadData { onChange() }
    }

    private func wipeLocked() {
        defaults.removeObject(forKey: Key.owner)
        defaults.removeObject(forKey: Key.services)
        defaults.removeObject(forKey: Key.incidents)
        defaults.removeObject(forKey: Key.onCall)
    }

    // MARK: writes (app)

    /// Nil removes the part: the widget then asks to open the app. Rows beyond `maxRows` are dropped.
    @discardableResult
    func publishServices(owner: String, _ data: WidgetServicesData?) -> Bool {
        var trimmed: WidgetServicesData? = data
        if var value: WidgetServicesData = trimmed, value.rows.count > WidgetServicesData.maxRows {
            value.rows = Array(value.rows.prefix(WidgetServicesData.maxRows))
            trimmed = value
        }
        return write(owner: owner, key: Key.services, value: trimmed, updatedAt: trimmed?.updatedAt) { (raw: Data) -> Date? in
            WidgetSnapshotStore.decode(WidgetServicesData.self, from: raw)?.updatedAt
        }
    }

    @discardableResult
    func publishIncidents(owner: String, _ data: WidgetIncidentsData?) -> Bool {
        return write(owner: owner, key: Key.incidents, value: data, updatedAt: data?.updatedAt) { (raw: Data) -> Date? in
            WidgetSnapshotStore.decode(WidgetIncidentsData.self, from: raw)?.updatedAt
        }
    }

    @discardableResult
    func publishOnCall(owner: String, _ data: WidgetOnCallData?) -> Bool {
        return write(owner: owner, key: Key.onCall, value: data, updatedAt: data?.updatedAt) { (raw: Data) -> Date? in
            WidgetSnapshotStore.decode(WidgetOnCallData.self, from: raw)?.updatedAt
        }
    }

    /// Returns true when the stored value changed (and the widgets were asked to redraw).
    private func write<T: Encodable>(owner: String, key: String, value: T?, updatedAt: Date?, storedAt: (Data) -> Date?) -> Bool {
        var encoded: Data? = nil
        if let item: T = value {
            guard let data: Data = try? WidgetSnapshotStore.makeEncoder().encode(item) else { return false }
            encoded = data
        }
        let tag: String = WidgetSnapshotStore.ownerTag(owner)
        lock.lock()
        // Signed out, or another account: refuse.
        guard defaults.string(forKey: Key.owner) == tag else {
            lock.unlock()
            return false
        }
        let old: Data? = defaults.data(forKey: key)
        // An older answer that arrived late never replaces a newer one.
        if let at: Date = updatedAt, let stored: Data = old, let oldAt: Date = storedAt(stored), oldAt > at {
            lock.unlock()
            return false
        }
        if old == encoded {
            lock.unlock()
            return false
        }
        if let data: Data = encoded {
            defaults.set(data, forKey: key)
        } else {
            defaults.removeObject(forKey: key)
        }
        lock.unlock()
        onChange()
        return true
    }

    // MARK: read (widget extension)

    func read() -> WidgetSnapshot {
        lock.lock()
        defer { lock.unlock() }
        return WidgetSnapshot(
            owner: defaults.string(forKey: Key.owner),
            services: defaults.data(forKey: Key.services).flatMap { (raw: Data) -> WidgetServicesData? in WidgetSnapshotStore.decode(WidgetServicesData.self, from: raw) },
            incidents: defaults.data(forKey: Key.incidents).flatMap { (raw: Data) -> WidgetIncidentsData? in WidgetSnapshotStore.decode(WidgetIncidentsData.self, from: raw) },
            onCall: defaults.data(forKey: Key.onCall).flatMap { (raw: Data) -> WidgetOnCallData? in WidgetSnapshotStore.decode(WidgetOnCallData.self, from: raw) }
        )
    }

    // MARK: coding

    static func makeEncoder() -> JSONEncoder {
        let encoder: JSONEncoder = JSONEncoder()
        encoder.dateEncodingStrategy = .secondsSince1970
        encoder.outputFormatting = [.sortedKeys]
        return encoder
    }

    /// A damaged value is the same as no value.
    static func decode<T: Decodable>(_ type: T.Type, from data: Data) -> T? {
        let decoder: JSONDecoder = JSONDecoder()
        decoder.dateDecodingStrategy = .secondsSince1970
        return try? decoder.decode(type, from: data)
    }
}
