import SwiftUI

/// Tab bar from the spec: Инциденты / Сервисы / Дежурства / Профиль. All but the profile are placeholders until their tasks land.
/// Icons are SF Symbols for now; Phosphor is a follow-up.
struct MainTabView: View {
    let user: SessionUser

    var body: some View {
        TabView {
            PlaceholderTab(titleKey: "tab.incidents")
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
