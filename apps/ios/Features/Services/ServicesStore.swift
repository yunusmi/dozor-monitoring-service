import Foundation
import SwiftUI

/// A service with its state, for the M3 list.
struct ServiceRow: Equatable, Identifiable {
    var service: Service
    var state: ServiceState?
    var id: String { return service.id }
}

/// M3: environments, services of the chosen environment and their states.
@MainActor
final class ServicesStore: ObservableObject {
    enum LoadState: Equatable {
        case idle
        case loading
        case loaded
        /// Localization key of the message.
        case failed(String)
    }

    @Published private(set) var environments: [DozorEnvironment] = []
    @Published private(set) var selectedEnvID: String? = nil
    @Published private(set) var services: [Service] = []
    @Published private(set) var states: [String: ServiceState] = [:]
    @Published private(set) var loadState: LoadState = .idle
    @Published private(set) var isStale: Bool = false
    @Published private(set) var lastLoadedAt: Date? = nil
    /// True when the server has more services than the pages the app follows: the list is cut.
    @Published private(set) var isTruncated: Bool = false

    let source: DozorSource
    let clock: DozorClock
    private(set) var timeZone: TimeZone
    /// Pages are followed up to this many: a bound against a server that never ends a cursor.
    static let maxPages: Int = 10
    static let pageLimit: Int = 200
    private var generation: Int = 0
    /// The widget tile (M10). Nil: no widgets (demo, tests).
    private let extras: WidgetPublishing?
    private var servicesGate: PublishGate<WidgetServicesData> = PublishGate<WidgetServicesData>(refreshEvery: ExtrasLogic.servicesRenewal)

    init(source: DozorSource, timeZone: TimeZone = TimeZone.current, clock: DozorClock = DozorClock.system, extras: WidgetPublishing? = nil) {
        self.source = source
        self.timeZone = timeZone
        self.clock = clock
        self.extras = extras
    }

    /// Hands the loaded environment to the widgets, unless nothing visible changed since the last hand-over (WidgetKit reload budget).
    /// Not published: a truncated list (its counts would be wrong) and a list without states (the graph call failed: "0 из N" would be a lie).
    private func publishExtras() {
        guard let extras: WidgetPublishing = extras, let env: DozorEnvironment = selectedEnvironment, !isTruncated else { return }
        guard !states.isEmpty || services.isEmpty else { return }
        let now: Date = clock.now()
        let data: WidgetServicesData = ExtrasLogic.servicesData(envName: env.name, services: services, states: states, updatedAt: now)
        guard servicesGate.shouldPublish(ExtrasLogic.content(data), now: now) else { return }
        extras.publishServices(data)
    }

    func setTimeZone(_ zone: TimeZone) {
        objectWillChange.send()
        timeZone = zone
    }

    var rows: [ServiceRow] {
        return services.map { (service: Service) -> ServiceRow in ServiceRow(service: service, state: states[service.id]) }
    }

    /// "15 из 16 в норме": services in the `ok` state and all services.
    var summary: (healthy: Int, total: Int) {
        let healthy: Int = rows.filter { (row: ServiceRow) -> Bool in row.state == .ok }.count
        return (healthy, services.count)
    }

    var selectedEnvironment: DozorEnvironment? {
        return environments.first(where: { (env: DozorEnvironment) -> Bool in env.id == selectedEnvID })
    }

    /// Production first (the tab opens on it), otherwise the first environment.
    static func defaultEnvironment(in list: [DozorEnvironment]) -> DozorEnvironment? {
        return list.first(where: { (env: DozorEnvironment) -> Bool in env.key == "production" }) ?? list.first
    }

    func refresh() async {
        generation += 1
        let mine: Int = generation
        if services.isEmpty { loadState = .loading }
        do {
            var envs: [DozorEnvironment] = environments
            // Environments are reloaded every time (a new one may exist); a failed call keeps the known list.
            do {
                envs = try await source.environments()
            } catch {
                if envs.isEmpty { throw error }
            }
            let chosenID: String? = selectedEnvID.flatMap { (id: String) -> String? in
                envs.contains(where: { (env: DozorEnvironment) -> Bool in env.id == id }) ? id : nil
            } ?? ServicesStore.defaultEnvironment(in: envs)?.id
            let loaded: (services: [Service], states: [String: ServiceState], truncated: Bool) = try await load(env: chosenID)
            guard mine == generation else { return }
            environments = envs
            selectedEnvID = chosenID
            services = loaded.services
            states = loaded.states
            isTruncated = loaded.truncated
            loadState = .loaded
            isStale = false
            lastLoadedAt = clock.now()
            publishExtras()
        } catch {
            guard mine == generation else { return }
            // A failed refresh keeps what is on screen, marked with its age.
            if services.isEmpty {
                loadState = .failed((error as? APIError)?.messageKey ?? "error.generic")
            } else {
                loadState = .loaded
                isStale = true
            }
        }
    }

    func select(environment id: String) async {
        guard id != selectedEnvID else { return }
        selectedEnvID = id
        services = []
        states = [:]
        isTruncated = false
        await refresh()
    }

    private func load(env: String?) async throws -> (services: [Service], states: [String: ServiceState], truncated: Bool) {
        var all: [Service] = []
        var cursor: String? = nil
        var pages: Int = 0
        repeat {
            let page: ServicePage = try await source.services(env: env, cursor: cursor, limit: ServicesStore.pageLimit)
            all.append(contentsOf: page.items)
            cursor = page.nextCursor
            pages += 1
        } while cursor != nil && pages < ServicesStore.maxPages
        var table: [String: ServiceState] = [:]
        // The states are a second call: without them the list still shows, with "no data" markers.
        if let graph: ServiceGraphDTO = try? await source.serviceGraph(env: env) {
            for node in graph.nodes {
                if let state: ServiceState = node.state { table[node.id] = state }
            }
        }
        return (all, table, cursor != nil)
    }
}

/// M4: checks of one service and the quick actions.
@MainActor
final class ServiceDetailStore: ObservableObject {
    enum ActionState: Equatable {
        case idle
        case running
        case done
        /// Localization key of the message.
        case failed(String)
    }

    @Published private(set) var checks: [CheckSummary] = []
    @Published private(set) var loadState: ServicesStore.LoadState = .idle
    @Published private(set) var silenceState: ActionState = .idle
    /// Set after a successful silence: the end of the window.
    @Published private(set) var silencedUntil: Date? = nil

    let service: Service
    let state: ServiceState?
    let envID: String?
    let source: DozorSource
    static let silenceMinutes: Int = 60
    private let keys: ActionKeys
    private let clock: DozorClock
    /// Frozen with the key: a retry sends the same window and title.
    private var plan: SilencePlan? = nil

    init(service: Service, state: ServiceState?, envID: String?, source: DozorSource, keys: ActionKeys? = nil, clock: DozorClock = DozorClock.system) {
        self.service = service
        self.state = state
        self.envID = envID
        self.source = source
        self.keys = keys ?? ActionKeys()
        self.clock = clock
    }

    /// End of the window a tap would create now (for the confirmation text).
    func proposedEnd() -> Date {
        return plan?.endsAt ?? clock.now().addingTimeInterval(Double(ServiceDetailStore.silenceMinutes) * 60)
    }

    func load() async {
        if checks.isEmpty { loadState = .loading }
        do {
            checks = try await source.serviceChecks(serviceID: service.id, env: envID)
            loadState = .loaded
        } catch {
            if checks.isEmpty { loadState = .failed((error as? APIError)?.messageKey ?? "error.generic") } else { loadState = .loaded }
        }
    }

    /// "Тишина 1 ч" (all environments). One key and one frozen body per tap, until it succeeds or the server refuses it for good.
    func silence() async {
        guard silenceState != .running, silencedUntil == nil else { return }
        silenceState = .running
        let action: String = "silence:" + service.id
        let frozen: SilencePlan
        if keys.hasKey(for: action), let existing: SilencePlan = plan, existing.endsAt > clock.now() {
            frozen = existing
        } else {
            frozen = SilencePlan.make(now: clock.now(), minutes: ServiceDetailStore.silenceMinutes, title: L10n.string("service.silence.title"))
            plan = frozen
            keys.discard(action)
        }
        let key: String = keys.key(for: action)
        do {
            try await source.silenceService(serviceID: service.id, plan: frozen, idempotencyKey: key)
            keys.settle(action, error: nil)
            plan = nil
            silencedUntil = frozen.endsAt
            silenceState = .done
        } catch {
            keys.settle(action, error: error)
            if !keys.hasKey(for: action) { plan = nil }
            silenceState = .failed((error as? APIError)?.messageKey ?? "error.generic")
        }
    }
}
