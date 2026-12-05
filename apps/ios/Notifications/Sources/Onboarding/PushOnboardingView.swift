import SwiftUI

/// When the push onboarding (M7, M8) is shown: once per install after sign-in, unless everything is already allowed.
enum PushOnboarding {
    static let doneKey: String = "dozor.push.onboardingDone"

    static func shouldShow(done: Bool, snapshot: PushPermissionSnapshot, criticalAsked: Bool) -> Bool {
        guard !done else { return false }
        return PushPermissionLogic.primaryAction(snapshot, criticalAsked: criticalAsked) != .proceed
    }

    static func markDone(_ defaults: UserDefaults = UserDefaults.standard) {
        defaults.set(true, forKey: doneKey)
    }

    static func isDone(_ defaults: UserDefaults = UserDefaults.standard) -> Bool {
        return defaults.bool(forKey: doneKey)
    }
}

/// M7 (permissions) then M8 (test alert). The progress bar has three segments: sign-in was the first.
/// `onFinish` runs when the person is done or skips; the caller closes the screen. Also opened from the profile (`startAt: .test`
/// or `.permissions`), where it is the same flow.
@MainActor
struct PushOnboardingView: View {
    enum Step: Equatable {
        case permissions
        case test
    }

    @StateObject private var permissions: PushPermissions = PushPermissions()
    @StateObject private var test: TestAlertModel = TestAlertModel()
    @State private var step: Step
    @Environment(\.scenePhase) private var scenePhase: ScenePhase
    let onFinish: () -> Void

    init(startAt: Step = .permissions, onFinish: @escaping () -> Void) {
        _step = State(initialValue: startAt)
        self.onFinish = onFinish
    }

    var body: some View {
        ZStack {
            DZColor.bg.ignoresSafeArea()
            VStack(alignment: .leading, spacing: 20) {
                OnboardingProgress(filled: step == .permissions ? 2 : 3, total: 3)
                switch step {
                case .permissions:
                    PermissionsStepView(permissions: permissions, onNext: { step = .test }, onLater: finish)
                case .test:
                    TestAlertStepView(test: test, permissions: permissions, onDone: finish)
                }
            }
            .frame(maxWidth: DZLayout.maxContentWidth)
            .padding(.horizontal, DZSpace.screen)
            .padding(.top, DZSpace.screen)
            .padding(.bottom, 36)
            .frame(maxWidth: .infinity)
        }
        .task {
            await permissions.refresh()
        }
        .onChange(of: scenePhase) { (_: ScenePhase, phase: ScenePhase) in
            // Back from Settings: the switches may have changed.
            if phase == .active { Task { await permissions.refresh() } }
        }
    }

    private func finish() {
        test.cancel()
        PushOnboarding.markDone()
        onFinish()
    }
}

/// The three-segment bar at the top of M7/M8.
struct OnboardingProgress: View {
    let filled: Int
    let total: Int

    var body: some View {
        HStack(spacing: 6) {
            ForEach(0..<total, id: \.self) { (index: Int) in
                Capsule()
                    .fill(index < filled ? DZColor.accent : DZColor.neutral800)
                    .frame(height: 3)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(PushText.format("push.onboarding.progress", filled, total)))
    }
}

/// M7: "Чтобы алерт разбудил даже ночью".
@MainActor
struct PermissionsStepView: View {
    @ObservedObject var permissions: PushPermissions
    let onNext: () -> Void
    let onLater: () -> Void
    @State private var isBusy: Bool = false

    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            VStack(alignment: .leading, spacing: 8) {
                Text(PushText.string("push.perm.title"))
                    .font(DZFont.inter(28, relativeTo: .largeTitle, weight: .medium))
                    .foregroundColor(DZColor.text)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityAddTraits(.isHeader)
                Text(PushText.string("push.perm.subtitle"))
                    .font(DZFont.body)
                    .foregroundColor(DZColor.neutral400)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.top, 12)
            PermissionRowView(
                icon: "bell.badge",
                title: PushText.string("push.perm.critical.title"),
                subtitle: subtitle(base: "push.perm.critical.sub", state: criticalState),
                state: criticalState,
                highlighted: criticalState != .granted
            )
            PermissionRowView(
                icon: "bell",
                title: PushText.string("push.perm.notifications.title"),
                subtitle: subtitle(base: "push.perm.notifications.sub", state: notificationsState),
                state: notificationsState,
                highlighted: false
            )
            Spacer(minLength: 0)
            VStack(spacing: DZSpace.s3) {
                Button {
                    Task { await primary() }
                } label: {
                    Text(primaryLabel)
                }
                .buttonStyle(DZButtonStyle(kind: .primary))
                .disabled(isBusy)
                if permissions.primaryAction != .proceed {
                    Button {
                        onLater()
                    } label: {
                        Text(PushText.string("push.perm.later"))
                    }
                    .buttonStyle(DZButtonStyle(kind: .ghost))
                }
                Text(PushText.string("push.perm.footer"))
                    .font(DZFont.caption)
                    .foregroundColor(DZColor.neutral500)
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: .infinity)
            }
        }
    }

    private var criticalState: PermissionRowState {
        return PushPermissionLogic.criticalRow(permissions.snapshot, criticalAsked: permissions.criticalAsked)
    }

    private var notificationsState: PermissionRowState {
        return PushPermissionLogic.notificationsRow(permissions.snapshot)
    }

    private func subtitle(base: String, state: PermissionRowState) -> String {
        switch state {
        case .denied: return PushText.string("push.perm.state.denied")
        case .unavailable: return PushText.string("push.perm.state.unavailable")
        case .granted, .notAsked: return PushText.string(base)
        }
    }

    private var primaryLabel: String {
        switch permissions.primaryAction {
        case .request:
            return criticalState == .unavailable ? PushText.string("push.perm.allowNotifications") : PushText.string("push.perm.allowCritical")
        case .openSettings:
            return PushText.string("push.perm.openSettings")
        case .proceed:
            return PushText.string("push.perm.next")
        }
    }

    private func primary() async {
        guard !isBusy else { return }
        isBusy = true
        defer { isBusy = false }
        switch permissions.primaryAction {
        case .request:
            await permissions.request()
            // Allowed (with or without critical): on to the test. Refused: stay, the button now opens Settings.
            if permissions.snapshot.canNotify { onNext() }
        case .openSettings:
            permissions.openSettings()
        case .proceed:
            onNext()
        }
    }
}

/// One permission card of M7.
struct PermissionRowView: View {
    let icon: String
    let title: String
    let subtitle: String
    let state: PermissionRowState
    let highlighted: Bool

    var body: some View {
        HStack(alignment: .top, spacing: 14) {
            Image(systemName: icon)
                .font(.system(size: 22))
                .foregroundColor(DZColor.accent)
                .frame(width: 26)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 3) {
                Text(title)
                    .font(DZFont.body)
                    .foregroundColor(DZColor.text)
                Text(subtitle)
                    .font(DZFont.caption)
                    .foregroundColor(DZColor.neutral400)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
            Image(systemName: stateIcon)
                .font(.system(size: 20))
                .foregroundColor(state == .granted ? DZColor.accent : DZColor.neutral500)
                .accessibilityHidden(true)
        }
        .padding(14)
        .background(RoundedRectangle(cornerRadius: DZRadius.md).fill(DZColor.surface))
        .overlay(
            RoundedRectangle(cornerRadius: DZRadius.md)
                .stroke(highlighted ? DZColor.accent : Color.clear, lineWidth: 1)
        )
        .accessibilityElement(children: .combine)
        .accessibilityValue(Text(PushText.string(stateLabelKey)))
    }

    private var stateIcon: String {
        switch state {
        case .granted: return "checkmark.circle.fill"
        case .notAsked: return "circle"
        case .denied: return "xmark.circle"
        case .unavailable: return "minus.circle"
        }
    }

    private var stateLabelKey: String {
        switch state {
        case .granted: return "push.perm.a11y.granted"
        case .notAsked: return "push.perm.a11y.notAsked"
        case .denied: return "push.perm.a11y.denied"
        case .unavailable: return "push.perm.a11y.unavailable"
        }
    }
}

/// M8: "Проверим на деле". The countdown starts when the screen opens, as in the mockup.
@MainActor
struct TestAlertStepView: View {
    @ObservedObject var test: TestAlertModel
    @ObservedObject var permissions: PushPermissions
    let onDone: () -> Void
    @State private var started: Bool = false

    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            VStack(alignment: .leading, spacing: 8) {
                Text(PushText.string("push.test.title"))
                    .font(DZFont.inter(28, relativeTo: .largeTitle, weight: .medium))
                    .foregroundColor(DZColor.text)
                    .accessibilityAddTraits(.isHeader)
                Text(PushText.format("push.test.subtitle", Int(PushTestAlert.delay)))
                    .font(DZFont.body)
                    .foregroundColor(DZColor.neutral400)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.top, 12)
            countdown
                .frame(maxWidth: .infinity)
                .padding(.vertical, 20)
            VStack(alignment: .leading, spacing: 10) {
                ForEach(test.steps) { (item: TestAlertStep) in
                    TestStepRow(step: item)
                }
            }
            Spacer(minLength: 0)
            VStack(spacing: DZSpace.s3) {
                switch test.phase {
                case .delivered:
                    Button { onDone() } label: { Text(PushText.string("push.test.done")) }
                        .buttonStyle(DZButtonStyle(kind: .primary))
                    Button { Task { await run() } } label: { Text(PushText.string("push.test.again")) }
                        .buttonStyle(DZButtonStyle(kind: .ghost))
                case .failed:
                    Button { Task { await run() } } label: { Text(PushText.string("push.test.again")) }
                        .buttonStyle(DZButtonStyle(kind: .primary))
                    Button { onDone() } label: { Text(PushText.string("push.test.skip")) }
                        .buttonStyle(DZButtonStyle(kind: .ghost))
                case .idle, .counting:
                    Button { onDone() } label: { Text(PushText.string("push.test.skip")) }
                        .buttonStyle(DZButtonStyle(kind: .ghost))
                }
            }
        }
        .task {
            guard !started else { return }
            started = true
            await run()
        }
    }

    private func run() async {
        await permissions.refresh()
        await test.start(criticalAllowed: PushPermissionLogic.criticalAllowed(permissions.snapshot))
    }

    private var countdown: some View {
        TimelineView(.periodic(from: Date(), by: 1)) { _ in
            ZStack {
                Circle()
                    .stroke(DZColor.accent, lineWidth: 2)
                    .shadow(color: DZColor.accent.opacity(0.3), radius: 20)
                countdownLabel
            }
            .frame(width: 140, height: 140)
            .accessibilityElement(children: .combine)
        }
    }

    @ViewBuilder
    private var countdownLabel: some View {
        switch test.phase {
        case .counting(let firesAt):
            let left: Int = TestAlertLogic.secondsLeft(firesAt: firesAt, now: test.clock.now())
            if left > 0 {
                Text(String(left))
                    .font(DZFont.inter(44, relativeTo: .largeTitle, weight: .medium))
                    .foregroundColor(DZColor.text)
                    .monospacedDigit()
                    .accessibilityLabel(Text(PushText.format("push.test.a11y.secondsLeft", left)))
            } else {
                ProgressView()
                    .tint(DZColor.accent)
                    .accessibilityLabel(Text(PushText.string("push.test.step.wait")))
            }
        case .delivered:
            Image(systemName: "checkmark")
                .font(.system(size: 40, weight: .medium))
                .foregroundColor(DZColor.accent)
                .accessibilityLabel(Text(PushText.string("push.test.step.delivered")))
        case .idle, .failed:
            Image(systemName: "bell.badge")
                .font(.system(size: 36))
                .foregroundColor(DZColor.neutral500)
                .accessibilityHidden(true)
        }
    }
}

private struct TestStepRow: View {
    let step: TestAlertStep

    var body: some View {
        HStack(spacing: 10) {
            icon
                .frame(width: 20, height: 20)
                .accessibilityHidden(true)
            Text(PushText.string(step.labelKey))
                .font(DZFont.inter(14, relativeTo: .subheadline))
                .foregroundColor(step.state == .done ? DZColor.text : DZColor.neutral300)
                .fixedSize(horizontal: false, vertical: true)
        }
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder
    private var icon: some View {
        switch step.state {
        case .done:
            Image(systemName: "checkmark.circle.fill").foregroundColor(DZColor.accent)
        case .pending:
            Image(systemName: "circle").foregroundColor(DZColor.neutral500)
        case .active:
            ProgressView().controlSize(.small).tint(DZColor.accent300)
        case .manual:
            Image(systemName: "moon").foregroundColor(DZColor.accent300)
        case .failed:
            Image(systemName: "exclamationmark.circle").foregroundColor(DZColor.accent300)
        }
    }
}

#Preview("M7") {
    PushOnboardingView(startAt: .permissions, onFinish: {})
}

#Preview("M8") {
    PushOnboardingView(startAt: .test, onFinish: {})
}
