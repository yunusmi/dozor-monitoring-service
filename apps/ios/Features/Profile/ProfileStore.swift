import Foundation
import SwiftUI

/// M5: profile (name, language, time zone: Q-62) and the personal notification switches.
@MainActor
final class ProfileStore: ObservableObject {
    enum LoadState: Equatable {
        case idle
        case loading
        case loaded
        /// Localization key of the message.
        case failed(String)
    }

    enum SaveState: Equatable {
        case idle
        case saving
        case saved
        /// Localization key of the message.
        case failed(String)
    }

    @Published private(set) var me: Me? = nil
    @Published private(set) var rules: [UserRule] = []
    @Published private(set) var rulesLoaded: Bool = false
    @Published private(set) var loadState: LoadState = .idle
    @Published private(set) var profileSave: SaveState = .idle
    @Published private(set) var rulesSave: SaveState = .idle
    @Published var nameDraft: String = ""
    @Published var localeDraft: AppLocale = .ru
    @Published var timezoneDraft: String = "UTC"

    let source: DozorSource
    private(set) var user: SessionUser
    private let onUserChanged: (SessionUser) -> Void
    private let applyLanguage: (String) -> Void

    init(source: DozorSource, user: SessionUser, onUserChanged: @escaping (SessionUser) -> Void = { (_: SessionUser) in }, applyLanguage: @escaping (String) -> Void = ProfileStore.rememberLanguage) {
        self.source = source
        self.user = user
        self.onUserChanged = onUserChanged
        self.applyLanguage = applyLanguage
        resetDrafts(from: user)
    }

    /// Language for the next launch: iOS picks the app language from `AppleLanguages` when the process starts.
    nonisolated static func rememberLanguage(_ code: String) {
        UserDefaults.standard.set([code], forKey: "AppleLanguages")
    }

    private func resetDrafts(from user: SessionUser) {
        nameDraft = user.name ?? ""
        localeDraft = AppLocale(rawValue: user.locale) ?? .ru
        timezoneDraft = user.timezone
    }

    // MARK: load

    func load() async {
        if me == nil { loadState = .loading }
        do {
            let loaded: Me = try await source.me()
            me = loaded
            adopt(loaded, applyLocale: false)
            loadState = .loaded
        } catch {
            // The signed-in user (stored with the session) is enough to show the screen.
            loadState = me == nil ? .failed((error as? APIError)?.messageKey ?? "error.generic") : .loaded
        }
        if let loadedRules: UserRules = try? await source.notificationRules() {
            rules = loadedRules.rules
            rulesLoaded = true
        }
    }

    private func adopt(_ loaded: Me, applyLocale: Bool) {
        let next: SessionUser = loaded.sessionUser
        let changed: Bool = next != user
        user = next
        resetDrafts(from: next)
        if changed { onUserChanged(next) }
        if applyLocale { applyLanguage(loaded.locale) }
    }

    // MARK: profile

    /// Only the changed fields are sent; nothing to send is not an error.
    func pendingChange() -> UpdateMeRequest? {
        var request: UpdateMeRequest = UpdateMeRequest(name: nil, timezone: nil, locale: nil)
        var changed: Bool = false
        let trimmed: String = nameDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty, trimmed != (user.name ?? "") {
            request.name = trimmed
            changed = true
        }
        if timezoneDraft != user.timezone, TimeZone(identifier: timezoneDraft) != nil {
            request.timezone = timezoneDraft
            changed = true
        }
        if localeDraft.rawValue != user.locale {
            request.locale = localeDraft.rawValue
            changed = true
        }
        return changed ? request : nil
    }

    var hasPendingChange: Bool {
        return pendingChange() != nil
    }

    /// PATCH /me (no Idempotency-Key: PATCH is idempotent by nature).
    func saveProfile() async {
        guard profileSave != .saving, let request: UpdateMeRequest = pendingChange() else { return }
        profileSave = .saving
        do {
            let updated: Me = try await source.updateMe(request)
            me = updated
            adopt(updated, applyLocale: request.locale != nil)
            profileSave = .saved
        } catch {
            profileSave = .failed((error as? APIError)?.messageKey ?? "error.generic")
        }
    }

    // MARK: notification switches

    var criticalOn: Bool { return NotificationToggles.isOn(severity: NotificationToggles.critical, in: rules) }
    var warningOn: Bool { return NotificationToggles.isOn(severity: NotificationToggles.warning, in: rules) }
    var onlyOnShiftOn: Bool { return NotificationToggles.onlyOnShift(in: rules) }
    var quietHoursOn: Bool { return NotificationToggles.quietHoursOn(in: rules) }

    func setCritical(_ on: Bool) async {
        await replaceRules(NotificationToggles.setSeverity(NotificationToggles.critical, on: on, in: rules))
    }

    func setWarning(_ on: Bool) async {
        await replaceRules(NotificationToggles.setSeverity(NotificationToggles.warning, on: on, in: rules))
    }

    func setOnlyOnShift(_ on: Bool) async {
        await replaceRules(NotificationToggles.setOnlyOnShift(on, in: rules))
    }

    func setQuietHours(_ on: Bool) async {
        await replaceRules(NotificationToggles.setQuietHours(on, timezone: user.timezone, in: rules))
    }

    /// The switch moves at once; a refusal puts it back. One save at a time: a second switch waits for the first.
    private func replaceRules(_ next: [UserRule]) async {
        guard rulesSave != .saving, next != rules else { return }
        let before: [UserRule] = rules
        rules = next
        rulesSave = .saving
        do {
            let saved: UserRules = try await source.saveNotificationRules(UserRules(rules: next))
            rules = saved.rules
            rulesSave = .saved
        } catch {
            rules = before
            rulesSave = .failed((error as? APIError)?.messageKey ?? "error.generic")
        }
    }
}

/// Time zones for the picker: IANA identifiers with the current offset, filtered by a search text.
enum TimeZoneCatalog {
    static func identifiers() -> [String] {
        return TimeZone.knownTimeZoneIdentifiers.sorted()
    }

    static func filtered(_ query: String, in all: [String]) -> [String] {
        let needle: String = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().replacingOccurrences(of: " ", with: "_")
        guard !needle.isEmpty else { return all }
        return all.filter { (id: String) -> Bool in id.lowercased().contains(needle) }
    }
}
