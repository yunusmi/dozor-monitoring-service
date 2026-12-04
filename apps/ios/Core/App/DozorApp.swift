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
    @EnvironmentObject private var router: DeepLinkRouter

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
        .onChange(of: session.state) { (old: SessionManager.State, new: SessionManager.State) in
            // A target must not outlive the user it was meant for (sign-out, account switch).
            if DeepLinkRouter.shouldClear(oldUserID: RootView.userID(old), newUserID: RootView.userID(new)) {
                router.clear()
            }
        }
    }

    private static func userID(_ state: SessionManager.State) -> String? {
        if case .signedIn(let user) = state { return user.id }
        return nil
    }
}
