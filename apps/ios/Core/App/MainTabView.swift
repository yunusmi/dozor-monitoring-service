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
        TabView {
            AdaptiveIncidentsView(store: incidents)
                .tabItem { Label("tab.incidents", systemImage: "exclamationmark.triangle") }
            ServicesListView(store: services)
                .tabItem { Label("tab.services", systemImage: "square.stack.3d.up") }
            OnCallView(store: onCall)
                .tabItem { Label("tab.oncall", systemImage: "calendar") }
            ProfileView(store: profile)
                .tabItem { Label("tab.profile", systemImage: "person.crop.circle") }
        }
        .toolbarBackground(DZColor.surface, for: .tabBar)
        .toolbarBackground(.visible, for: .tabBar)
        .onChange(of: user.timezone) { (_: String, newZone: String) in
            let zone: TimeZone = IncidentFormat.timeZone(named: newZone)
            onCall.setViewerZone(zone)
            services.setTimeZone(zone)
        }
        .fullScreenCover(item: alertBinding) { (alert: Incident) in
            CriticalAlertView(store: incidents, incident: alert)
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
