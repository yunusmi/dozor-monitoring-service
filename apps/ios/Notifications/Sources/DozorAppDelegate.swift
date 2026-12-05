import UIKit

/// The UIKit side that SwiftUI's `App` lacks: the notification delegate must be in place before `didFinishLaunching` returns
/// (iOS delivers the action of a background launch right after), and the APNs token arrives here.
/// Wired with `@UIApplicationDelegateAdaptor(DozorAppDelegate.self)` in `DozorApp`.
final class DozorAppDelegate: NSObject, UIApplicationDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        PushNotificationCoordinator.shared.install()
        IncidentLiveActivities.shared.install()
        PushRegistration.shared.install()
        Task { await PushRegistration.shared.refresh() }
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        PushRegistration.shared.didRegister(deviceToken: deviceToken)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        // No APNs (simulator without push support, no aps-environment entitlement): the app works without push.
    }
}
