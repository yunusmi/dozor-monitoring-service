import Foundation
import SwiftUI
import CryptoKit

/// State machine of the signed-out flow: server (M1) -> sign in -> [email code | second factor], plus sign up and reset.
@MainActor
final class AuthViewModel: ObservableObject {
    enum Step: Equatable {
        case server
        case signIn
        case signUp
        case verifyEmail(email: String)
        case mfa(ticket: String)
        case forgot
        case forgotSent
    }

    enum ServerKind: Equatable {
        case cloud
        case custom
    }

    private let session: SessionManager

    @Published var step: Step = .server
    @Published var serverKind: ServerKind
    @Published var region: Region
    @Published var customAddress: String
    @Published var email: String = ""
    @Published var password: String = ""
    @Published var code: String = ""
    @Published var backupCode: String = ""
    @Published var useBackupCode: Bool = false
    @Published private(set) var isBusy: Bool = false
    @Published private(set) var errorMessage: String? = nil
    /// Set after a submit attempt so field hints appear only once the user has tried.
    @Published private(set) var showValidation: Bool = false

    /// One Idempotency-Key per logical action: reused for a retry with the same input, dropped on success or when the input changes.
    private var pendingKeys: [String: (fingerprint: String, key: String)] = [:]

    private func key(for action: String, fingerprint: String) -> String {
        if let pending = pendingKeys[action], pending.fingerprint == fingerprint { return pending.key }
        let fresh: String = UUID().uuidString
        pendingKeys[action] = (fingerprint: fingerprint, key: fresh)
        return fresh
    }

    /// SHA-256 over the parts (unit separator between them): the plaintext password is never kept in memory by the key cache.
    private func fp(_ parts: String...) -> String {
        let digest: SHA256.Digest = SHA256.hash(data: Data(parts.joined(separator: "\u{1F}").utf8))
        return digest.map { (byte: UInt8) -> String in String(format: "%02x", byte) }.joined()
    }

    private func succeeded(_ action: String) {
        pendingKeys[action] = nil
    }

    init(session: SessionManager) {
        self.session = session
        switch session.target {
        case .cloud(let region):
            self.serverKind = .cloud
            self.region = region
            self.customAddress = ""
        case .custom(let url):
            self.serverKind = .custom
            self.region = .ru
            self.customAddress = url.absoluteString
        }
    }

    // MARK: validation (drives button state and inline hints)

    var isServerValid: Bool {
        switch serverKind {
        case .cloud: return true
        case .custom: return Validators.normalizedServerURL(customAddress, allowHTTP: BuildConfig.isDebug) != nil
        }
    }

    var isSignInValid: Bool {
        return Validators.isValidEmail(email) && Validators.isValidLoginPassword(password)
    }

    var isSignUpValid: Bool {
        return Validators.isValidEmail(email) && Validators.isValidNewPassword(password)
    }

    var isCodeValid: Bool {
        return Validators.isValidSixDigitCode(code)
    }

    var isMfaValid: Bool {
        return useBackupCode ? Validators.isValidBackupCode(backupCode) : Validators.isValidSixDigitCode(code)
    }

    var codeError: String? {
        guard showValidation, !useBackupCode, !Validators.isValidSixDigitCode(code) else { return nil }
        return L10n.string("validation.code.invalid")
    }

    var backupCodeError: String? {
        guard showValidation, useBackupCode, !Validators.isValidBackupCode(backupCode) else { return nil }
        return L10n.string("validation.backup.invalid")
    }

    var emailError: String? {
        guard showValidation, !Validators.isValidEmail(email) else { return nil }
        return L10n.string("validation.email.invalid")
    }

    var passwordError: String? {
        guard showValidation else { return nil }
        if step == .signUp {
            return Validators.isValidNewPassword(password) ? nil : L10n.string("validation.password.short")
        }
        return Validators.isValidLoginPassword(password) ? nil : L10n.string("validation.password.required")
    }

    // MARK: navigation

    func go(_ newStep: Step) {
        errorMessage = nil
        showValidation = false
        step = newStep
    }

    func back() {
        switch step {
        case .signIn: go(.server)
        case .signUp, .forgot, .forgotSent: go(.signIn)
        case .verifyEmail, .mfa:
            code = ""
            backupCode = ""
            useBackupCode = false
            go(.signIn)
        case .server: break
        }
    }

    // MARK: actions

    func continueFromServer() {
        showValidation = true
        guard isServerValid else {
            errorMessage = L10n.string("validation.server.invalid")
            return
        }
        switch serverKind {
        case .cloud:
            session.select(target: .cloud(region))
        case .custom:
            guard let url: URL = Validators.normalizedServerURL(customAddress, allowHTTP: BuildConfig.isDebug) else { return }
            session.select(target: .custom(url))
        }
        go(.signIn)
    }

    func signIn() async {
        showValidation = true
        guard isSignInValid, !isBusy else { return }
        await run(action: "login") {
            let outcome: LoginOutcome = try await self.session.source.login(
                email: self.trimmedEmail, password: self.password,
                idempotencyKey: self.key(for: "login", fingerprint: self.fp(self.trimmedEmail, self.password))
            )
            self.succeeded("login")
            switch outcome {
            case .mfaRequired(let ticket):
                self.code = ""
                self.backupCode = ""
                self.useBackupCode = false
                self.go(.mfa(ticket: ticket))
            case .session(let response):
                try self.finish(response)
            }
        } onAPIError: { (error: APIError) -> Bool in
            if error.code == "email_not_verified" {
                self.go(.verifyEmail(email: self.trimmedEmail))
                return true
            }
            return false
        }
    }

    func signUp() async {
        showValidation = true
        guard isSignUpValid, !isBusy else { return }
        await run(action: "signup") {
            try await self.session.source.signup(
                email: self.trimmedEmail, password: self.password,
                idempotencyKey: self.key(for: "signup", fingerprint: self.fp(self.trimmedEmail, self.password))
            )
            self.succeeded("signup")
            self.code = ""
            self.go(.verifyEmail(email: self.trimmedEmail))
        }
    }

    func verifyEmail() async {
        showValidation = true
        guard case .verifyEmail(let target) = step, isCodeValid, !isBusy else { return }
        await run(action: "verifyEmail") {
            let response: SessionResponse = try await self.session.source.verifyEmail(
                email: target, code: self.code,
                idempotencyKey: self.key(for: "verifyEmail", fingerprint: self.fp(target, self.code))
            )
            self.succeeded("verifyEmail")
            try self.finish(response)
        }
    }

    func submitMfa() async {
        showValidation = true
        guard case .mfa(let ticket) = step, isMfaValid, !isBusy else { return }
        let factor: MfaFactor = useBackupCode
            ? .backup(backupCode.trimmingCharacters(in: .whitespacesAndNewlines))
            : .totp(code)
        await run(action: "mfa") {
            let fingerprint: String = self.fp(ticket, self.useBackupCode ? "b:" + self.backupCode : "t:" + self.code)
            let response: SessionResponse = try await self.session.source.submitMfa(
                ticket: ticket, factor: factor, idempotencyKey: self.key(for: "mfa", fingerprint: fingerprint)
            )
            self.succeeded("mfa")
            try self.finish(response)
        }
    }

    func requestReset() async {
        showValidation = true
        guard Validators.isValidEmail(email), !isBusy else { return }
        await run(action: "forgot") {
            try await self.session.source.requestPasswordReset(
                email: self.trimmedEmail, idempotencyKey: self.key(for: "forgot", fingerprint: self.fp(self.trimmedEmail))
            )
            self.succeeded("forgot")
            self.go(.forgotSent)
        }
    }

    // MARK: helpers

    private var trimmedEmail: String {
        return email.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func finish(_ response: SessionResponse) throws {
        try session.complete(response)
        // The root view switches to the tab bar; drop secrets from memory of this flow.
        password = ""
        code = ""
        backupCode = ""
    }

    private func run(
        action: String,
        _ work: @MainActor () async throws -> Void,
        onAPIError: (APIError) -> Bool = { (_: APIError) -> Bool in false }
    ) async {
        isBusy = true
        errorMessage = nil
        defer { isBusy = false }
        do {
            try await work()
        } catch let error as APIError {
            if error == .cancelled { return }
            // Keep the key only where the server may have processed the call (transport errors, 5xx, 429); drop it after a definite 4xx.
            if case .server(let status, _, _, _) = error, status >= 400, status < 500, status != 429 { pendingKeys[action] = nil }
            if error == .unauthenticated { pendingKeys[action] = nil }
            if onAPIError(error) { return }
            errorMessage = L10n.string(error.messageKey)
        } catch {
            errorMessage = L10n.string("error.generic")
        }
    }
}
