import SwiftUI

/// Tab bar from the spec: Инциденты / Сервисы / Дежурства / Профиль.
/// Icons are SF Symbols for now; Phosphor is a follow-up.
@MainActor
struct MainTabView: View {
    let user: SessionUser
    /// Owned by the session (created at restore, shared with widgets and watch): the view only observes it.
    @ObservedObject private var incidents: IncidentsStore
    @StateObject private var services: ServicesStore
    @StateObject private var onCall: OnCallStore
    @StateObject private var profile: ProfileStore
    @EnvironmentObject private var router: DeepLinkRouter
    @State private var selection: AppTab = .incidents
    @State private var openedIncident: IncidentRoute? = nil

    @MainActor
    init(user: SessionUser, session: SessionManager) {
        self.user = user
        let zone: TimeZone = IncidentFormat.timeZone(named: user.timezone)
        self.incidents = session.incidentsStore(for: user)
        _services = StateObject(wrappedValue: ServicesStore(source: session.source, timeZone: zone, extras: session.extras))
        _onCall = StateObject(wrappedValue: OnCallStore(source: session.source, userID: user.id, viewerZone: zone, extras: session.extras))
        _profile = StateObject(wrappedValue: ProfileStore(source: session.source, user: user, onUserChanged: { [weak session] (changed: SessionUser) in
            session?.updateUser(changed)
        }))
    }

    var body: some View {
        TabView(selection: $selection) {
            AdaptiveIncidentsView(store: incidents)
                .tabItem { Label("tab.incidents", systemImage: "exclamationmark.triangle") }
                .tag(AppTab.incidents)
            ServicesListView(store: services)
                .tabItem { Label("tab.services", systemImage: "square.stack.3d.up") }
                .tag(AppTab.services)
            OnCallView(store: onCall)
                .tabItem { Label("tab.oncall", systemImage: "calendar") }
                .tag(AppTab.onCall)
            ProfileView(store: profile)
                .tabItem { Label("tab.profile", systemImage: "person.crop.circle") }
                .tag(AppTab.profile)
        }
        .toolbarBackground(DZColor.surface, for: .tabBar)
        .toolbarBackground(.visible, for: .tabBar)
        // A push or a notification action refreshes the list; each loaded list updates the Live Activities (T-103).
        .pushIncidentSync(store: incidents)
        .onChange(of: user.timezone) { (_: String, newZone: String) in
            let zone: TimeZone = IncidentFormat.timeZone(named: newZone)
            onCall.setViewerZone(zone)
            services.setTimeZone(zone)
        }
        .onAppear { apply(router.consume()) }
        .onChange(of: router.pending) { (_: DeepLink?, _: DeepLink?) in apply(router.consume()) }
        .sheet(item: $openedIncident) { (route: IncidentRoute) in
            NavigationStack {
                IncidentDetailView(store: incidents, incidentID: route.id)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("incident.alert.close") { openedIncident = nil }
                        }
                    }
            }
        }
        .fullScreenCover(item: alertBinding) { (alert: Incident) in
            CriticalAlertView(store: incidents, incident: alert)
        }
    }

    private func apply(_ link: DeepLink?) {
        guard let link: DeepLink = link else { return }
        switch link {
        case .tab(let tab):
            selection = tab
        case .incident(let id):
            selection = .incidents
            openedIncident = IncidentRoute(id: id)
        }
    }

    /// B1 is shown while the store has a critical incident nobody has taken; it closes only through the store.
    private var alertBinding: Binding<Incident?> {
        return Binding<Incident?>(
            get: { incidents.alertIncident },
            // A full-screen cover cannot be swiped away; it closes only through the store (take, escalate, snooze).
            set: { (_: Incident?) in }
        )
    }
}
