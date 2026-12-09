import SwiftUI

@main
struct DozorApp: App {
    /// Notification delegate, categories and the APNs token (T-103): in place before a background launch delivers an action.
    @UIApplicationDelegateAdaptor(DozorAppDelegate.self) private var appDelegate: DozorAppDelegate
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
                // A tapped notification opens its incident through the same router as the dozor:// links.
                .onAppear { PushNotificationCoordinator.shared.attach(router: router) }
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
                    // M7/M8 once after sign-in, while push is not fully allowed.
                    .pushOnboarding()
            }
        }
        .onChange(of: session.state) { (old: SessionManager.State, new: SessionManager.State) in
            // A target must not outlive the user it was meant for (sign-out, account switch).
            if DeepLinkRouter.shouldClear(oldUserID: RootView.userID(old), newUserID: RootView.userID(new)) {
                router.clear()
            }
            // Device registration and Live Activities follow the account (T-103).
            PushSessionEvents.sessionChanged(oldUserID: RootView.userID(old), newUserID: RootView.userID(new))
        }
    }

    private static func userID(_ state: SessionManager.State) -> String? {
        if case .signedIn(let user) = state { return user.id }
        return nil
    }
}
