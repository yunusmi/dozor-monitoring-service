import SwiftUI

/// Tab bar from the spec: Инциденты / Сервисы / Дежурства / Профиль. All but the profile are placeholders until their tasks land.
/// Icons are SF Symbols for now; Phosphor is a follow-up.
@MainActor
struct MainTabView: View {
    let user: SessionUser
    @StateObject private var incidents: IncidentsStore

    @MainActor
    init(user: SessionUser, session: SessionManager) {
        self.user = user
        _incidents = StateObject(wrappedValue: IncidentsStore.make(session: session, user: user))
    }

    var body: some View {
        TabView {
            IncidentsListView(store: incidents)
                .tabItem { Label("tab.incidents", systemImage: "exclamationmark.triangle") }
            PlaceholderTab(titleKey: "tab.services")
                .tabItem { Label("tab.services", systemImage: "square.stack.3d.up") }
            PlaceholderTab(titleKey: "tab.oncall")
                .tabItem { Label("tab.oncall", systemImage: "calendar") }
            ProfileTab(user: user)
                .tabItem { Label("tab.profile", systemImage: "person.crop.circle") }
        }
        .toolbarBackground(DZColor.surface, for: .tabBar)
        .toolbarBackground(.visible, for: .tabBar)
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

struct PlaceholderTab: View {
    let titleKey: LocalizedStringKey

    var body: some View {
        ZStack {
            DZColor.bg.ignoresSafeArea()
            VStack(alignment: .leading, spacing: DZSpace.s3) {
                Text(titleKey)
                    .font(DZFont.title)
                    .foregroundColor(DZColor.text)
                Text("placeholder.soon")
                    .font(DZFont.body)
                    .foregroundColor(DZColor.neutral400)
                Spacer()
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, DZSpace.screen)
            .padding(.top, DZSpace.screen)
        }
    }
}

struct ProfileTab: View {
    @EnvironmentObject private var session: SessionManager
    let user: SessionUser
    @State private var isSigningOut: Bool = false

    var body: some View {
        ZStack {
            DZColor.bg.ignoresSafeArea()
            VStack(alignment: .leading, spacing: DZSpace.s6) {
                Text("tab.profile")
                    .font(DZFont.title)
                    .foregroundColor(DZColor.text)
                Text(L10n.format("profile.signedInAs", user.email))
                    .font(DZFont.body)
                    .foregroundColor(DZColor.neutral300)
                Button {
                    isSigningOut = true
                    Task {
                        await session.signOut()
                        isSigningOut = false
                    }
                } label: {
                    Text("profile.signout")
                }
                .buttonStyle(DZButtonStyle(kind: .secondary))
                .disabled(isSigningOut)
                Spacer()
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, DZSpace.screen)
            .padding(.top, DZSpace.screen)
        }
    }
}
