import SwiftUI

@main
struct DozorApp: App {
    @StateObject private var session: SessionManager = AppBootstrap.makeSessionManager()
    @StateObject private var router: DeepLinkRouter = DeepLinkRouter()

    var body: some Scene {
        WindowGroup {
            RootView()
                .environmentObject(session)
                .environmentObject(router)
                .onOpenURL { (url: URL) in router.handle(url: url) }
                .onContinueUserActivity(DeepLinkParser.incidentActivityType) { (activity: NSUserActivity) in
                    router.handle(activity: activity)
                }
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
