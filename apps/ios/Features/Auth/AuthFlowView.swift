import SwiftUI

/// Signed-out flow. One scrollable form per step with the action button pinned to the bottom (works from iPhone SE to Pro Max).
struct AuthFlowView: View {
    @StateObject private var vm: AuthViewModel

    @MainActor
    init(session: SessionManager) {
        _vm = StateObject(wrappedValue: AuthViewModel(session: session))
    }

    var body: some View {
        stepView
            .animation(.easeOut(duration: 0.2), value: vm.step)
    }

    @ViewBuilder
    private var stepView: some View {
        switch vm.step {
        case .server:
            ServerStepView(vm: vm)
        case .signIn:
            SignInStepView(vm: vm)
        case .signUp:
            SignUpStepView(vm: vm)
        case .verifyEmail(let email):
            VerifyEmailStepView(vm: vm, email: email)
        case .mfa:
            MfaStepView(vm: vm)
        case .forgot:
            ForgotStepView(vm: vm, sent: false)
        case .forgotSent:
            ForgotStepView(vm: vm, sent: true)
        }
    }
}

/// Shared page frame: optional back button, title block, scrolling content, pinned actions.
struct AuthPage<Content: View, Actions: View>: View {
    let titleKey: LocalizedStringKey
    var subtitle: String? = nil
    var showsBack: Bool = true
    var onBack: () -> Void = {}
    @ViewBuilder var content: () -> Content
    @ViewBuilder var actions: () -> Actions

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: DZSpace.s8) {
                if showsBack {
                    Button(action: onBack) {
                        Label("auth.back", systemImage: "chevron.left")
                    }
                    .buttonStyle(DZButtonStyle(kind: .ghost))
                    .frame(maxWidth: 140, alignment: .leading)
                }
                VStack(alignment: .leading, spacing: DZSpace.s2) {
                    Text(titleKey)
                        .font(DZFont.title)
                        .foregroundColor(DZColor.text)
                        .accessibilityAddTraits(.isHeader)
                    if let subtitle: String = subtitle {
                        Text(subtitle)
                            .font(DZFont.body)
                            .foregroundColor(DZColor.neutral400)
                    }
                }
                content()
            }
            .padding(.horizontal, DZSpace.screen)
            .padding(.top, DZSpace.s6)
            .padding(.bottom, DZSpace.s8)
            .frame(maxWidth: DZLayout.maxContentWidth, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
        .scrollDismissesKeyboard(.interactively)
        .safeAreaInset(edge: .bottom) {
            VStack(spacing: DZSpace.s3) {
                actions()
            }
            .padding(.horizontal, DZSpace.screen)
            .padding(.vertical, DZSpace.s4)
            .frame(maxWidth: DZLayout.maxContentWidth)
            .frame(maxWidth: .infinity)
            .background(DZColor.bg)
        }
    }
}

struct ErrorLine: View {
    let message: String?

    var body: some View {
        if let message: String = message {
            Text(message)
                .font(DZFont.bodySmall)
                .foregroundColor(DZColor.accent300)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityIdentifier("auth.error")
        }
    }
}

struct BusyLabel: View {
    let titleKey: LocalizedStringKey
    let isBusy: Bool

    var body: some View {
        HStack(spacing: DZSpace.s3) {
            if isBusy { ProgressView() }
            Text(titleKey)
        }
    }
}

// MARK: M1 server

struct ServerStepView: View {
    @ObservedObject var vm: AuthViewModel

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: DZSpace.s8) {
                DZLogoMark()
                VStack(alignment: .leading, spacing: DZSpace.s2) {
                    Text("auth.server.title")
                        .font(DZFont.hero)
                        .foregroundColor(DZColor.text)
                        .accessibilityAddTraits(.isHeader)
                    Text("auth.server.tagline")
                        .font(DZFont.body)
                        .foregroundColor(DZColor.neutral400)
                }
                Picker("auth.server.kind", selection: $vm.serverKind) {
                    Text("auth.server.cloud").tag(AuthViewModel.ServerKind.cloud)
                    Text("auth.server.custom").tag(AuthViewModel.ServerKind.custom)
                }
                .pickerStyle(.segmented)

                if vm.serverKind == .cloud && Region.hasRegionChoice {
                    VStack(alignment: .leading, spacing: DZSpace.s2) {
                        Text("auth.server.region")
                            .font(DZFont.bodySmall)
                            .foregroundColor(DZColor.neutral400)
                        Picker("auth.server.region", selection: $vm.region) {
                            Text("region.ru").tag(Region.ru)
                            Text("region.eu").tag(Region.eu)
                        }
                        .pickerStyle(.segmented)
                    }
                } else if vm.serverKind == .custom {
                    DZTextField(
                        label: "auth.server.address",
                        text: $vm.customAddress,
                        keyboard: .URL,
                        contentType: .URL,
                        submitLabel: .go,
                        errorText: nil,
                        onSubmit: { vm.continueFromServer() }
                    )
                }
                ErrorLine(message: vm.errorMessage)
            }
            .padding(.horizontal, DZSpace.screen)
            .padding(.top, 48)
            .padding(.bottom, DZSpace.s8)
            .frame(maxWidth: DZLayout.maxContentWidth, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
        .scrollDismissesKeyboard(.interactively)
        .safeAreaInset(edge: .bottom) {
            Button(action: { vm.continueFromServer() }) {
                Text("auth.server.continue")
            }
            .buttonStyle(DZButtonStyle(kind: .primary))
                        .padding(.horizontal, DZSpace.screen)
            .padding(.vertical, DZSpace.s4)
            .frame(maxWidth: DZLayout.maxContentWidth)
            .frame(maxWidth: .infinity)
            .background(DZColor.bg)
        }
    }
}

// MARK: sign in

struct SignInStepView: View {
    @ObservedObject var vm: AuthViewModel

    var body: some View {
        AuthPage(titleKey: "auth.signin.title", onBack: { vm.back() }, content: {
            VStack(alignment: .leading, spacing: DZSpace.s6) {
                DZTextField(label: "auth.field.email", text: $vm.email, keyboard: .emailAddress, contentType: .username, errorText: vm.emailError)
                DZTextField(
                    label: "auth.field.password", text: $vm.password, isSecure: true, contentType: .password,
                    submitLabel: .go, errorText: vm.passwordError, onSubmit: { Task { await vm.signIn() } }
                )
                Button(action: { vm.go(.forgot) }) { Text("auth.signin.forgot") }
                    .buttonStyle(DZButtonStyle(kind: .ghost))
                    .frame(maxWidth: 220, alignment: .leading)
                ErrorLine(message: vm.errorMessage)
            }
        }, actions: {
            Button(action: { Task { await vm.signIn() } }) {
                BusyLabel(titleKey: "auth.signin.submit", isBusy: vm.isBusy)
            }
            .buttonStyle(DZButtonStyle(kind: .primary))
            .disabled(vm.isBusy)
            Button(action: { vm.go(.signUp) }) { Text("auth.signin.signup") }
                .buttonStyle(DZButtonStyle(kind: .ghost))
        })
    }
}

// MARK: sign up

struct SignUpStepView: View {
    @ObservedObject var vm: AuthViewModel

    var body: some View {
        AuthPage(titleKey: "auth.signup.title", onBack: { vm.back() }, content: {
            VStack(alignment: .leading, spacing: DZSpace.s6) {
                DZTextField(label: "auth.field.email", text: $vm.email, keyboard: .emailAddress, contentType: .username, errorText: vm.emailError)
                DZTextField(
                    label: "auth.field.password", text: $vm.password, isSecure: true, contentType: .newPassword,
                    submitLabel: .go, errorText: vm.passwordError, onSubmit: { Task { await vm.signUp() } }
                )
                StrengthMeter(level: Validators.passwordStrength(vm.password))
                Text("auth.password.hint")
                    .font(DZFont.caption)
                    .foregroundColor(DZColor.neutral500)
                ErrorLine(message: vm.errorMessage)
            }
        }, actions: {
            Button(action: { Task { await vm.signUp() } }) {
                BusyLabel(titleKey: "auth.signup.submit", isBusy: vm.isBusy)
            }
            .buttonStyle(DZButtonStyle(kind: .primary))
            .disabled(vm.isBusy)
        })
    }
}

/// 4-segment password indicator from the sign-up spec.
struct StrengthMeter: View {
    let level: Int

    var body: some View {
        HStack(spacing: 4) {
            ForEach(0..<4, id: \.self) { (index: Int) in
                RoundedRectangle(cornerRadius: 2)
                    .fill(index < level ? DZColor.accent : DZColor.neutral800)
                    .frame(height: 4)
            }
        }
        .accessibilityHidden(true)
    }
}

// MARK: email code

struct VerifyEmailStepView: View {
    @ObservedObject var vm: AuthViewModel
    let email: String

    var body: some View {
        AuthPage(
            titleKey: "auth.verify.title",
            subtitle: L10n.format("auth.verify.subtitle", email),
            onBack: { vm.back() },
            content: {
                VStack(alignment: .leading, spacing: DZSpace.s6) {
                    DZTextField(
                        label: "auth.field.code", text: $vm.code, keyboard: .numberPad, contentType: .oneTimeCode,
                        submitLabel: .go, errorText: vm.codeError, onSubmit: { Task { await vm.verifyEmail() } }
                    )
                    .onChange(of: vm.code) { (_: String, newValue: String) in
                        let cleaned: String = Validators.sanitizedCode(newValue)
                        if cleaned != newValue { vm.code = cleaned }
                    }
                    ErrorLine(message: vm.errorMessage)
                }
            },
            actions: {
                Button(action: { Task { await vm.verifyEmail() } }) {
                    BusyLabel(titleKey: "auth.verify.submit", isBusy: vm.isBusy)
                }
                .buttonStyle(DZButtonStyle(kind: .primary))
                .disabled(vm.isBusy)
            }
        )
    }
}

// MARK: second factor

struct MfaStepView: View {
    @ObservedObject var vm: AuthViewModel

    var body: some View {
        AuthPage(
            titleKey: "auth.mfa.title",
            subtitle: L10n.string(vm.useBackupCode ? "auth.mfa.subtitle.backup" : "auth.mfa.subtitle.totp"),
            onBack: { vm.back() },
            content: {
                VStack(alignment: .leading, spacing: DZSpace.s6) {
                    if vm.useBackupCode {
                        DZTextField(
                            label: "auth.field.backupCode", text: $vm.backupCode, submitLabel: .go, errorText: vm.backupCodeError,
                            onSubmit: { Task { await vm.submitMfa() } }
                        )
                    } else {
                        DZTextField(
                            label: "auth.field.code", text: $vm.code, keyboard: .numberPad, contentType: .oneTimeCode,
                            submitLabel: .go, errorText: vm.codeError, onSubmit: { Task { await vm.submitMfa() } }
                        )
                        .onChange(of: vm.code) { (_: String, newValue: String) in
                            let cleaned: String = Validators.sanitizedCode(newValue)
                            if cleaned != newValue { vm.code = cleaned }
                        }
                    }
                    Button(action: { vm.useBackupCode.toggle() }) {
                        Text(vm.useBackupCode ? "auth.mfa.useTotp" : "auth.mfa.useBackup")
                    }
                    .buttonStyle(DZButtonStyle(kind: .ghost))
                    ErrorLine(message: vm.errorMessage)
                }
            },
            actions: {
                Button(action: { Task { await vm.submitMfa() } }) {
                    BusyLabel(titleKey: "auth.mfa.submit", isBusy: vm.isBusy)
                }
                .buttonStyle(DZButtonStyle(kind: .primary))
                .disabled(vm.isBusy)
            }
        )
    }
}

// MARK: forgot password

struct ForgotStepView: View {
    @ObservedObject var vm: AuthViewModel
    let sent: Bool

    var body: some View {
        AuthPage(
            titleKey: "auth.forgot.title",
            subtitle: sent ? L10n.string("auth.forgot.sent") : L10n.string("auth.forgot.subtitle"),
            onBack: { vm.back() },
            content: {
                VStack(alignment: .leading, spacing: DZSpace.s6) {
                    if !sent {
                        DZTextField(
                            label: "auth.field.email", text: $vm.email, keyboard: .emailAddress, contentType: .username,
                            submitLabel: .go, errorText: vm.emailError, onSubmit: { Task { await vm.requestReset() } }
                        )
                    }
                    ErrorLine(message: vm.errorMessage)
                }
            },
            actions: {
                if !sent {
                    Button(action: { Task { await vm.requestReset() } }) {
                        BusyLabel(titleKey: "auth.forgot.submit", isBusy: vm.isBusy)
                    }
                    .buttonStyle(DZButtonStyle(kind: .primary))
                    .disabled(vm.isBusy)
                }
            }
        )
    }
}
