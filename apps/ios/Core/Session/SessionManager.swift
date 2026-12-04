import Foundation
import SwiftUI
import UIKit

enum L10n {
    /// Localized string by key (Localizable.strings, ru first).
    static func string(_ key: String) -> String {
        return NSLocalizedString(key, comment: "")
    }

    static func format(_ key: String, _ args: CVarArg...) -> String {
        return String(format: NSLocalizedString(key, comment: ""), arguments: args)
    }
}

/// Owns "who is signed in": restores the session from the Keychain, completes sign-in, signs out.
@MainActor
final class SessionManager: ObservableObject {
    enum State: Equatable {
        case signedOut
        case signedIn(SessionUser)
    }

    static let targetDefaultsKey: String = "dozor.server.target"

    /// Set once the app has run after an install. Keychain items survive an app reinstall, UserDefaults do not:
    /// a missing flag means a fresh install, so any leftover session is dropped.
    static let installMarkerKey: String = "dozor.installed"

    @Published private(set) var state: State
    @Published private(set) var target: ServerTarget
    private(set) var source: DozorSource

    private let vault: SessionVault
    private let defaults: UserDefaults
    private let makeSource: (ServerTarget) -> DozorSource
    private var expiryObserver: NSObjectProtocol?
    private var unlockObserver: NSObjectProtocol?
    /// True while the install check or the session read could not run (protected data locked, Keychain unreadable):
    /// the next `protectedDataBecameAvailable()` repeats them.
    private var needsReload: Bool = false
    /// Builds the persistent store of the offline queue for an owner (`QueueOwner`: server + user). Real builds use a file.
    var queueStoreFactory: (String) -> QueueStoring = { (_: String) -> QueueStoring in InMemoryQueueStore() } {
        didSet { cleanOrphanedQueues() }
    }
    /// Close of the last ended queue (tests await it; `signOut` awaits it itself).
    private(set) var lastQueueClose: Task<Void, Never>?
    /// Owners whose session ended before the real store factory was installed (during `init`): their files are removed on first use.
    private var orphanedOwners: [String] = []
    private var activeQueue: (owner: String, queue: OfflineActionQueue)?
    /// The incidents store of the signed-in account. It lives here (not in a view) so that it exists as soon as the session is
    /// restored, also when iOS launches the app in the background for a watch command ("Беру").
    private var activeIncidents: (owner: String, store: IncidentsStore)?
    /// Widgets and watch (T-104). Nil in demo mode and in tests that do not need it; set once by `enableExtras`.
    private(set) var extras: AppExtrasBridge?

    init(
        vault: SessionVault,
        defaults: UserDefaults = .standard,
        initialTarget: ServerTarget? = nil,
        protectedDataAvailable: Bool? = nil,
        makeSource: @escaping (ServerTarget) -> DozorSource
    ) {
        self.vault = vault
        self.defaults = defaults
        self.makeSource = makeSource
        let stored: ServerTarget? = defaults.string(forKey: SessionManager.targetDefaultsKey).flatMap { ServerTarget(storageValue: $0) }
        let resolved: ServerTarget = initialTarget ?? stored ?? BuildConfig.defaultTarget
        self.state = .signedOut
        self.target = resolved
        self.source = makeSource(resolved)
        // Before the first unlock (prewarm, background launch) UserDefaults and the Keychain may both be unreadable:
        // the fresh-install check is skipped then, and nothing is deleted.
        let dataAvailable: Bool = protectedDataAvailable ?? UIApplication.shared.isProtectedDataAvailable
        restoreStoredSession(protectedDataAvailable: dataAvailable)
        self.expiryObserver = NotificationCenter.default.addObserver(forName: .dozorSessionExpired, object: nil, queue: .main) { [weak self] (note: Notification) in
            let hash: Int? = note.userInfo?[dozorTokenHashKey] as? Int
            Task { @MainActor [weak self] in
                self?.expireSession(rejectedTokenHash: hash)
            }
        }
        self.unlockObserver = NotificationCenter.default.addObserver(forName: UIApplication.protectedDataDidBecomeAvailableNotification, object: nil, queue: .main) { [weak self] (_: Notification) in
            Task { @MainActor [weak self] in
                self?.protectedDataBecameAvailable()
            }
        }
    }

    /// Install check and session restore. The install marker is set only after a readable Keychain:
    /// an unreadable read leaves everything as it is and asks for a retry.
    private func restoreStoredSession(protectedDataAvailable: Bool) {
        needsReload = !protectedDataAvailable
        var result: SessionVault.ReadResult = vault.read()
        if protectedDataAvailable && !defaults.bool(forKey: SessionManager.installMarkerKey) {
            if case SessionVault.ReadResult.unavailable = result {
                needsReload = true
                return
            }
            // Fresh install: a Keychain item that survived the reinstall is dropped.
            vault.clear()
            defaults.set(true, forKey: SessionManager.installMarkerKey)
            result = SessionVault.ReadResult.none
        }
        switch result {
        case .session(let saved):
            if let sessionTarget: ServerTarget = ServerTarget(storageValue: saved.serverTarget) {
                // The session's own server wins: its tokens must never go to another host.
                if sessionTarget != target {
                    target = sessionTarget
                    source = makeSource(sessionTarget)
                }
                state = .signedIn(saved.user)
            } else {
                // The target of the stored session is unreadable: its queue (owner built from the raw value) goes with it.
                // (the real store factory is not installed yet during init: the file is removed on first use)
                orphanedOwners.append(QueueOwner.make(targetStorage: saved.serverTarget, userID: saved.user.id))
                vault.clear()
                state = .signedOut
            }
        case .none:
            state = .signedOut
        case .unavailable:
            needsReload = true
        }
    }

    /// Protected data became readable (first unlock after boot): repeat the install check and the read that could not run earlier.
    func protectedDataBecameAvailable() {
        guard needsReload else { return }
        restoreStoredSession(protectedDataAvailable: true)
        syncExtras()
    }

    // MARK: widgets and watch

    /// Turns the widgets and the watch on for this session manager and attaches the current session, if there is one.
    func enableExtras(_ bridge: AppExtrasBridge) {
        extras = bridge
        syncExtras()
    }

    /// The incidents store of the signed-in user on this server: one per account, shared by the screens, the widgets and the watch.
    func incidentsStore(for user: SessionUser) -> IncidentsStore {
        let owner: String = QueueOwner.make(targetStorage: target.storageValue, userID: user.id)
        if let active = activeIncidents, active.owner == owner { return active.store }
        let store: IncidentsStore = IncidentsStore.make(session: self, user: user)
        activeIncidents = (owner: owner, store: store)
        return store
    }

    /// Brings widgets and watch in line with `state`: signed out or expired wipes their data; a signed-in account (also a different
    /// one than before) is attached, which wipes the previous account's data first.
    private func syncExtras() {
        guard case .signedIn(let user) = state else {
            activeIncidents = nil
            // The session is not known yet (before first unlock, unreadable Keychain): that is not a sign-out. Nothing is wiped and the
            // watch keeps hearing "unavailable" (PhoneWatchBridge: no handler and not known signed out), until the repeated restore decides.
            if needsReload { return }
            extras?.signedOut()
            return
        }
        guard let bridge: AppExtrasBridge = extras else { return }
        let owner: String = QueueOwner.make(targetStorage: target.storageValue, userID: user.id)
        let isNew: Bool = activeIncidents?.owner != owner
        let store: IncidentsStore = incidentsStore(for: user)
        store.countsOpenOnServer = true
        bridge.attach(store: store, owner: owner)
        if isNew {
            // Load without waiting for a screen: a watch command must find the list when the app was started in the background.
            Task { @MainActor in
                await store.refresh()
                store.startMonitoring()
            }
        }
    }

    deinit {
        if let observer: NSObjectProtocol = expiryObserver {
            NotificationCenter.default.removeObserver(observer)
        }
        if let observer: NSObjectProtocol = unlockObserver {
            NotificationCenter.default.removeObserver(observer)
        }
    }

    // MARK: offline queue

    /// The offline queue of the signed-in user on this server. One actor per session, so a sign-out can close the very
    /// instance that a screen is using.
    func offlineQueue(for user: SessionUser) -> OfflineActionQueue {
        let owner: String = QueueOwner.make(targetStorage: target.storageValue, userID: user.id)
        if let active = activeQueue, active.owner == owner { return active.queue }
        endQueue()
        cleanOrphanedQueues()
        let queue: OfflineActionQueue = OfflineActionQueue(store: queueStoreFactory(owner))
        activeQueue = (owner: owner, queue: queue)
        return queue
    }

    /// Ends the queue of a finished session: the file goes at once, and the actor is closed so a send that is still in flight
    /// cannot write it back.
    @discardableResult
    private func endQueue(ownerOverride: String? = nil) -> Task<Void, Never>? {
        let owner: String? = ownerOverride ?? activeQueue?.owner
        var closing: Task<Void, Never>? = nil
        if let active = activeQueue {
            activeQueue = nil
            let queue: OfflineActionQueue = active.queue
            closing = Task { await queue.close() }
        }
        if let owner: String = owner { queueStoreFactory(owner).clear() }
        lastQueueClose = closing
        return closing
    }

    private func cleanOrphanedQueues() {
        let owners: [String] = orphanedOwners
        orphanedOwners = []
        for owner in owners { queueStoreFactory(owner).clear() }
    }

    /// Picks the server (M1). Allowed only while signed out: tokens belong to one server.
    func select(target newTarget: ServerTarget) {
        guard state == .signedOut else { return }
        target = newTarget
        source = makeSource(newTarget)
        defaults.set(newTarget.storageValue, forKey: SessionManager.targetDefaultsKey)
    }

    /// Stores the tokens and enters the app. Throws if the server sent no tokens or the Keychain refused them.
    func complete(_ response: SessionResponse) throws {
        guard let tokens: MobileTokens = response.tokens else { throw APIError.invalidResponse }
        try vault.save(StoredSession(user: response.user, tokens: tokens, savedAt: Date(), serverTarget: target.storageValue))
        // A session saved by this install: a later install check must not treat it as a leftover.
        defaults.set(true, forKey: SessionManager.installMarkerKey)
        state = .signedIn(response.user)
        syncExtras()
    }

    /// Owner of the queue of the current session (server + user), if signed in.
    private var currentOwner: String? {
        if case .signedIn(let user) = state { return QueueOwner.make(targetStorage: target.storageValue, userID: user.id) }
        return nil
    }

    /// The profile changed on the server (name, language, time zone): the signed-in user and the stored copy follow.
    /// Ignored for another user id or when nobody is signed in.
    func updateUser(_ user: SessionUser) {
        guard case .signedIn(let current) = state, current.id == user.id else { return }
        if let stored: StoredSession = vault.load() {
            try? vault.save(StoredSession(user: user, tokens: stored.tokens, savedAt: stored.savedAt, serverTarget: stored.serverTarget))
        }
        state = .signedIn(user)
    }

    /// Server-side revoke is best effort; local tokens are always removed.
    func signOut() async {
        let ownerBefore: String? = currentOwner
        if state != .signedOut {
            try? await source.revokeCurrentSession()
        }
        vault.clear()
        state = .signedOut
        syncExtras()
        if let closing: Task<Void, Never> = endQueue(ownerOverride: ownerBefore) {
            await closing.value
        }
    }

    /// Expires the session only if the rejected token is the current one: a late 401 of an old token
    /// (for example a request started before a new sign-in) must not sign the user out again.
    func expireSession(rejectedTokenHash: Int?) {
        guard state != .signedOut, let hash: Int = rejectedTokenHash else { return }
        guard vault.accessToken()?.hashValue == hash else { return }
        let ownerBefore: String? = currentOwner
        vault.clear()
        state = .signedOut
        syncExtras()
        endQueue(ownerOverride: ownerBefore)
    }
}

/// Wiring of the real and the demo stack.
enum AppBootstrap {
    static let demoLaunchArgument: String = "-dozorDemo"

    @MainActor
    static func makeSessionManager() -> SessionManager {
        if ProcessInfo.processInfo.arguments.contains(demoLaunchArgument) {
            return makeDemoSessionManager()
        }
        let vault: SessionVault = SessionVault(keychain: SystemKeychain())
        let manager: SessionManager = SessionManager(vault: vault) { (target: ServerTarget) -> DozorSource in
            let client: APIClient = APIClient(baseURL: target.baseURL, accessToken: { vault.accessToken() })
            return HTTPDozorSource(client: client)
        }
        manager.queueStoreFactory = { (owner: String) -> QueueStoring in FileQueueStore(owner: owner) }
        // After the queue factory (the store of the restored session needs the real queue file) and before any view exists.
        manager.enableExtras(AppExtrasBridge.shared)
        return manager
    }

    /// Fake source and in-memory keychain: no network, nothing persisted on the device.
    @MainActor
    static func makeDemoSessionManager() -> SessionManager {
        let vault: SessionVault = SessionVault(keychain: InMemoryKeychain())
        let fake: FakeDozorSource = FakeDozorSource(latencyMilliseconds: 400)
        return SessionManager(vault: vault, defaults: UserDefaults(suiteName: "dev.dozor.demo") ?? .standard, initialTarget: .cloud(.ru)) { (_: ServerTarget) -> DozorSource in
            fake
        }
    }
}
