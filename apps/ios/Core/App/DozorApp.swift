import SwiftUI

@main
struct DozorApp: App {
    @StateObject private var session: SessionManager = AppBootstrap.makeSessionManager()

    var body: some Scene {
        WindowGroup {
            RootView()
                .environmentObject(session)
                .tint(DZColor.accent)
        }
    }
}

/// M1 shell: signed-out flow, then the tab bar.
struct RootView: View {
    @EnvironmentObject private var session: SessionManager

    var body: some View {
        ZStack {
            DZColor.bg.ignoresSafeArea()
            switch session.state {
            case .signedOut:
                AuthFlowView(session: session)
            case .signedIn(let user):
                MainTabView(user: user, session: session)
            }
        }
    }
}
