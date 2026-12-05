import SwiftUI
import UIKit

/// Session changes that matter to push. Called from RootView's `onChange(of: session.state)`.
enum PushSessionEvents {
    /// `nil` = signed out. A sign-out or an account switch (a server change always goes through a sign-out) forgets this phone's
    /// registration record, so the previous account's pages can no longer act (`PushOwnerGuard`), clears Notification Centre and
    /// takes the previous person's Live Activities off the lock screen; a sign-in registers the device for the new account.
    @MainActor
    static func sessionChanged(oldUserID: String?, newUserID: String?) {
        if oldUserID != nil && oldUserID != newUserID {
            PushRegistration.shared.signedOut()
            PushNotificationCoordinator.clearForSessionChange()
            IncidentLiveActivities.shared.endAll()
        }
        if newUserID != nil && newUserID != oldUserID {
            Task { await PushRegistration.shared.refresh() }
        }
    }
}

/// Keeps the incident list and the Live Activities in step with push: a push or an action from a notification refreshes the
/// list, and every loaded list (server state) updates or ends the running activities.
struct PushIncidentSync: ViewModifier {
    @ObservedObject var store: IncidentsStore

    func body(content: Content) -> some View {
        content
            .onReceive(NotificationCenter.default.publisher(for: .dozorIncidentPushChanged)) { (_: Notification) in
                Task { await store.refresh() }
            }
            .onChange(of: store.incidents) { (_: [Incident], list: [Incident]) in
                IncidentLiveActivities.shared.sync(with: list)
            }
            .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { (_: Notification) in
                // Running activities of incidents outside the loaded list: read them, end the taken or resolved ones.
                let source: DozorSource = store.source
                let loaded: [Incident] = store.incidents
                Task {
                    await IncidentLiveActivities.shared.reconcile(loaded: loaded, fetch: { (id: String) async throws -> Incident in
                        try await source.incident(id: id).incident
                    })
                }
            }
    }
}

/// Shows M7/M8 once after sign-in when push is not fully allowed yet.
struct PushOnboardingGate: ViewModifier {
    @State private var isPresented: Bool = false
    @State private var checked: Bool = false

    func body(content: Content) -> some View {
        content
            .task {
                guard !checked else { return }
                checked = true
                let permissions: PushPermissions = PushPermissions()
                await permissions.refresh()
                isPresented = PushOnboarding.shouldShow(done: PushOnboarding.isDone(), snapshot: permissions.snapshot, criticalAsked: permissions.criticalAsked)
            }
            .fullScreenCover(isPresented: $isPresented) {
                PushOnboardingView(onFinish: { isPresented = false })
            }
    }
}

/// M5 entry ("Можно изменить позже в Профиле"): opens M7/M8 again. Same card look as the profile switches.
struct PushSettingsRow: View {
    @State private var isPresented: Bool = false

    var body: some View {
        Button {
            isPresented = true
        } label: {
            HStack(spacing: DZSpace.s4) {
                Image(systemName: "bell.badge")
                    .foregroundColor(DZColor.accent)
                    .accessibilityHidden(true)
                Text(PushText.string("push.profile.row"))
                    .font(DZFont.body)
                    .foregroundColor(DZColor.text)
                Spacer(minLength: 0)
                Image(systemName: "chevron.right")
                    .font(.system(size: 13, weight: .medium))
                    .foregroundColor(DZColor.neutral500)
                    .accessibilityHidden(true)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, DZSpace.s3)
            .frame(minHeight: DZLayout.minTap)
            .background(RoundedRectangle(cornerRadius: DZRadius.md).fill(DZColor.surface))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .fullScreenCover(isPresented: $isPresented) {
            PushOnboardingView(onFinish: { isPresented = false })
        }
    }
}

extension View {
    func pushIncidentSync(store: IncidentsStore) -> some View {
        return modifier(PushIncidentSync(store: store))
    }

    func pushOnboarding() -> some View {
        return modifier(PushOnboardingGate())
    }
}
