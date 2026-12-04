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
    @Published private(set) var rulesLoadState: LoadState = .idle
    /// Localization key of the last failed rules load (nil when none).
    var rulesLoadError: String? {
        if case .failed(let key) = rulesLoadState { return key }
        return nil
    }
    @Published private(set) var loadState: LoadState = .idle
    @Published private(set) var profileSave: SaveState = .idle
    @Published private(set) var rulesSave: SaveState = .idle
    @Published var nameDraft: String = "" { didSet { editedAfterSave() } }
    @Published var localeDraft: AppLocale = .ru { didSet { editedAfterSave() } }
    @Published var timezoneDraft: String = "UTC" { didSet { editedAfterSave() } }
    /// Localization key of a hint under the switches (quiet hours with only Critical left).
    @Published private(set) var rulesHint: String? = nil

    let source: DozorSource
    private(set) var user: SessionUser
    private let onUserChanged: (SessionUser) -> Void
    private let applyLanguage: (String) -> Void
    private var loadGeneration: Int = 0
    /// Bumped by every rules load and every rules save: a slow answer of an older one is dropped.
    private var rulesGeneration: Int = 0
    /// Rules removed by a switch, so turning it on again restores their steps.
    private var removedRules: [String: UserRule] = [:]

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
        loadGeneration += 1
        let mine: Int = loadGeneration
        if me == nil { loadState = .loading }
        do {
            let loaded: Me = try await source.me()
            guard mine == loadGeneration else { return }
            // Drafts the person is editing are kept: a reload must not throw their typing away.
            let dirty: Bool = pendingChange() != nil
            me = loaded
            adopt(loaded, applyLocale: false, resetDrafts: !dirty)
            loadState = .loaded
        } catch {
            guard mine == loadGeneration else { return }
            // The signed-in user (stored with the session) is enough to show the screen.
            loadState = me == nil ? .failed((error as? APIError)?.messageKey ?? "error.generic") : .loaded
        }
        rulesGeneration += 1
        let rulesMine: Int = rulesGeneration
        if !rulesLoaded { rulesLoadState = .loading }
        do {
            let loadedRules: UserRules = try await source.notificationRules()
            if rulesMine == rulesGeneration, rulesSave != .saving {
                rules = loadedRules.rules
                rulesLoaded = true
                rulesLoadState = .loaded
            }
        } catch {
            if rulesMine == rulesGeneration, !rulesLoaded {
                rulesLoadState = .failed((error as? APIError)?.messageKey ?? "error.generic")
            }
        }
    }

    private func editedAfterSave() {
        if profileSave == .saved { profileSave = .idle }
    }

    private func adopt(_ loaded: Me, applyLocale: Bool, resetDrafts reset: Bool) {
        let next: SessionUser = loaded.sessionUser
        let changed: Bool = next != user
        user = next
        if reset { resetDrafts(from: next) }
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
            adopt(updated, applyLocale: request.locale != nil, resetDrafts: true)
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
        await setSeverity(NotificationToggles.critical, on)
    }

    func setWarning(_ on: Bool) async {
        await setSeverity(NotificationToggles.warning, on)
    }

    private func setSeverity(_ severity: String, _ on: Bool) async {
        if !on, let old: UserRule = rules.first(where: { (rule: UserRule) -> Bool in rule.severity == severity }) { removedRules[severity] = old }
        await replaceRules(NotificationToggles.setSeverity(severity, on: on, in: rules, restoring: removedRules[severity]))
    }

    func setOnlyOnShift(_ on: Bool) async {
        await replaceRules(NotificationToggles.setOnlyOnShift(on, in: rules))
    }

    func setQuietHours(_ on: Bool) async {
        guard NotificationToggles.quietHoursApplicable(in: rules) else {
            // Quiet hours never apply to Critical, so with only Critical left there is nothing to change: say so.
            rulesHint = "profile.notif.quiet.none"
            return
        }
        await replaceRules(NotificationToggles.setQuietHours(on, timezone: user.timezone, in: rules))
    }

    /// The switch moves at once; a refusal puts it back. One save at a time: a second switch waits for the first.
    private func replaceRules(_ next: [UserRule]) async {
        guard rulesSave != .saving, next != rules else { return }
        // A rule read without its steps cannot be written back (PUT replaces the list): refuse instead of sending an empty list.
        guard next.allSatisfy({ (rule: UserRule) -> Bool in rule.isWritable }) else {
            rulesSave = .failed("error.generic")
            return
        }
        rulesGeneration += 1
        rulesHint = nil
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
    /// Built once: the system list is long and sorting it on every screen build is wasted work.
    static let all: [String] = TimeZone.knownTimeZoneIdentifiers.sorted()

    static func identifiers() -> [String] {
        return all
    }

    static func filtered(_ query: String, in all: [String]) -> [String] {
        let needle: String = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().replacingOccurrences(of: " ", with: "_")
        guard !needle.isEmpty else { return all }
        return all.filter { (id: String) -> Bool in id.lowercased().contains(needle) }
    }
}
