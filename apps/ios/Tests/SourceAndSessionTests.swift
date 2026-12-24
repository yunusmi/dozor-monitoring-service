import XCTest
@testable import Dozor

final class FakeSourceTests: XCTestCase {
    private let pw: String = FakeDozorSource.demoPassword

    func testPlainLoginGivesSessionWithTokens() async throws {
        let fake: FakeDozorSource = FakeDozorSource()
        let outcome: LoginOutcome = try await fake.login(email: "Demo@Dozor.run ", password: pw)
        guard case .session(let response) = outcome else { return XCTFail("expected a session") }
        XCTAssertEqual(response.user.email, "demo@dozor.test")
        XCTAssertNotNil(response.tokens)
    }

    func testWrongPasswordIsInvalidCredentials() async {
        let fake: FakeDozorSource = FakeDozorSource()
        do {
            _ = try await fake.login(email: "demo@dozor.test", password: "nope")
            XCTFail("expected an error")
        } catch {
            XCTAssertEqual((error as? APIError)?.code, "invalid_credentials")
        }
    }

    func testMfaFlowWithTotpAndSingleUseBackupCode() async throws {
        let fake: FakeDozorSource = FakeDozorSource()
        guard case .mfaRequired(let ticket) = try await fake.login(email: "mfa@dozor.test", password: pw) else { return XCTFail("expected mfa") }
        do {
            _ = try await fake.submitMfa(ticket: ticket, factor: .totp("000000"))
            XCTFail("expected an error")
        } catch {
            XCTAssertEqual((error as? APIError)?.code, "invalid_code")
        }
        _ = try await fake.submitMfa(ticket: ticket, factor: .totp("123456"))
        _ = try await fake.submitMfa(ticket: ticket, factor: .backup("backup-0001"))
        do {
            _ = try await fake.submitMfa(ticket: ticket, factor: .backup("backup-0001"))
            XCTFail("a backup code works once")
        } catch {
            XCTAssertEqual((error as? APIError)?.code, "invalid_code")
        }
    }

    func testSignupThenVerifyEmail() async throws {
        let fake: FakeDozorSource = FakeDozorSource()
        try await fake.signup(email: "fresh@dozor.test", password: "a-long-enough-password")
        do {
            _ = try await fake.login(email: "fresh@dozor.test", password: "a-long-enough-password")
            XCTFail("unverified account must not log in")
        } catch {
            XCTAssertEqual((error as? APIError)?.code, "email_not_verified")
        }
        let response: SessionResponse = try await fake.verifyEmail(email: "fresh@dozor.test", code: "123456")
        XCTAssertEqual(response.user.email, "fresh@dozor.test")
    }

    func testSignupRejectsTakenEmailAndWeakPassword() async {
        let fake: FakeDozorSource = FakeDozorSource()
        do {
            try await fake.signup(email: "demo@dozor.test", password: "a-long-enough-password")
            XCTFail("expected email_taken")
        } catch {
            XCTAssertEqual((error as? APIError)?.code, "email_taken")
        }
        do {
            try await fake.signup(email: "x@dozor.test", password: "short")
            XCTFail("expected password_weak")
        } catch {
            XCTAssertEqual((error as? APIError)?.code, "password_weak")
        }
    }

    func testScriptedErrorFiresOnce() async throws {
        let fake: FakeDozorSource = FakeDozorSource()
        await fake.setNextError(.offline)
        do {
            try await fake.requestPasswordReset(email: "a@b.co")
            XCTFail("expected an error")
        } catch {
            XCTAssertEqual(error as? APIError, .offline)
        }
        try await fake.requestPasswordReset(email: "a@b.co")
        let calls: [String] = await fake.calls
        XCTAssertEqual(calls, ["requestPasswordReset", "requestPasswordReset"])
    }
}

@MainActor
final class SessionManagerTests: XCTestCase {
    private func freshDefaults() -> UserDefaults {
        return UserDefaults(suiteName: "dev.dozor.tests." + UUID().uuidString)!
    }

    private func makeManager(_ vault: SessionVault, fake: FakeDozorSource = FakeDozorSource(), defaults: UserDefaults? = nil) -> SessionManager {
        let defaults: UserDefaults = defaults ?? freshDefaults()
        return SessionManager(vault: vault, defaults: defaults, initialTarget: .cloud(.ru)) { (_: ServerTarget) -> DozorSource in fake }
    }

    private func signInResponse(_ fake: FakeDozorSource) async throws -> SessionResponse {
        guard case .session(let response) = try await fake.login(email: "demo@dozor.test", password: FakeDozorSource.demoPassword) else {
            throw APIError.invalidResponse
        }
        return response
    }

    func testStartsSignedOutWithoutStoredSession() {
        let manager: SessionManager = makeManager(SessionVault(keychain: InMemoryKeychain()))
        XCTAssertEqual(manager.state, .signedOut)
    }

    func testCompleteStoresTokensAndRestoresOnNextLaunch() async throws {
        let keychain: InMemoryKeychain = InMemoryKeychain()
        let fake: FakeDozorSource = FakeDozorSource()
        let defaults: UserDefaults = freshDefaults()
        let manager: SessionManager = makeManager(SessionVault(keychain: keychain), fake: fake, defaults: defaults)
        let response: SessionResponse = try await signInResponse(fake)
        try manager.complete(response)
        XCTAssertEqual(manager.state, .signedIn(response.user))
        let relaunched: SessionManager = makeManager(SessionVault(keychain: keychain), fake: fake, defaults: defaults)
        XCTAssertEqual(relaunched.state, .signedIn(response.user))
    }

    func testCompleteWithoutTokensFails() {
        let manager: SessionManager = makeManager(SessionVault(keychain: InMemoryKeychain()))
        let user: SessionUser = SessionUser(id: "u", email: "a@b.co", name: nil, locale: "ru", timezone: "UTC")
        XCTAssertThrowsError(try manager.complete(SessionResponse(user: user, tokens: nil)))
        XCTAssertEqual(manager.state, .signedOut)
    }

    func testSignOutClearsTokensAndRevokesOnServer() async throws {
        let keychain: InMemoryKeychain = InMemoryKeychain()
        let fake: FakeDozorSource = FakeDozorSource()
        let vault: SessionVault = SessionVault(keychain: keychain)
        let manager: SessionManager = makeManager(vault, fake: fake)
        try manager.complete(try await signInResponse(fake))
        await manager.signOut()
        XCTAssertEqual(manager.state, .signedOut)
        XCTAssertNil(vault.load())
        let revoked: Int = await fake.revokeCount
        XCTAssertEqual(revoked, 1)
    }

    func testSignOutStillClearsLocallyWhenServerFails() async throws {
        let fake: FakeDozorSource = FakeDozorSource()
        let vault: SessionVault = SessionVault(keychain: InMemoryKeychain())
        let manager: SessionManager = makeManager(vault, fake: fake)
        try manager.complete(try await signInResponse(fake))
        await fake.setNextError(.offline)
        await manager.signOut()
        XCTAssertEqual(manager.state, .signedOut)
        XCTAssertNil(vault.load())
    }

    func testFreshInstallDropsLeftoverKeychainSession() throws {
        let keychain: InMemoryKeychain = InMemoryKeychain()
        let vault: SessionVault = SessionVault(keychain: keychain)
        let user: SessionUser = SessionUser(id: "u", email: "a@b.co", name: nil, locale: "ru", timezone: "UTC")
        try vault.save(StoredSession(user: user, tokens: MobileTokens(accessToken: "old", refreshToken: "r", expiresIn: 1), savedAt: Date(), serverTarget: "cloud:ru"))
        // UserDefaults is empty (as after a reinstall) while the Keychain item survived.
        let defaults: UserDefaults = freshDefaults()
        let manager: SessionManager = makeManager(vault, defaults: defaults)
        XCTAssertEqual(manager.state, .signedOut)
        XCTAssertNil(vault.load())
        XCTAssertTrue(defaults.bool(forKey: SessionManager.installMarkerKey))
    }

    func testUnreadableKeychainDoesNotClearTheSessionNorSetTheInstallMarker() throws {
        let keychain: InMemoryKeychain = InMemoryKeychain()
        let vault: SessionVault = SessionVault(keychain: keychain)
        let user: SessionUser = SessionUser(id: "u", email: "a@b.co", name: nil, locale: "ru", timezone: "UTC")
        try vault.save(StoredSession(user: user, tokens: MobileTokens(accessToken: "keep", refreshToken: "r", expiresIn: 1), savedAt: Date(), serverTarget: "cloud:ru"))
        keychain.failure = .unexpectedStatus(-25308) // errSecInteractionNotAllowed
        let defaults: UserDefaults = freshDefaults()
        let fake: FakeDozorSource = FakeDozorSource()
        let locked: SessionManager = SessionManager(vault: vault, defaults: defaults, initialTarget: .cloud(.ru), protectedDataAvailable: true) { (_: ServerTarget) -> DozorSource in fake }
        XCTAssertEqual(locked.state, .signedOut)
        XCTAssertFalse(defaults.bool(forKey: SessionManager.installMarkerKey), "the marker is set only after a readable Keychain")
        keychain.failure = nil
        XCTAssertEqual(vault.accessToken(), "keep", "an unreadable Keychain must not delete the session")
    }

    func testSessionIsReadAgainWhenProtectedDataBecomesAvailable() throws {
        let keychain: InMemoryKeychain = InMemoryKeychain()
        let vault: SessionVault = SessionVault(keychain: keychain)
        let user: SessionUser = SessionUser(id: "u", email: "a@b.co", name: nil, locale: "ru", timezone: "UTC")
        try vault.save(StoredSession(user: user, tokens: MobileTokens(accessToken: "keep", refreshToken: "r", expiresIn: 1), savedAt: Date(), serverTarget: "cloud:eu"))
        keychain.failure = .unexpectedStatus(-25308)
        let defaults: UserDefaults = freshDefaults()
        let fake: FakeDozorSource = FakeDozorSource()
        // An earlier launch already ran the install check; this launch happened before the first unlock.
        defaults.set(true, forKey: SessionManager.installMarkerKey)
        let manager: SessionManager = SessionManager(vault: vault, defaults: defaults, initialTarget: .cloud(.ru), protectedDataAvailable: true) { (_: ServerTarget) -> DozorSource in fake }
        XCTAssertEqual(manager.state, .signedOut)
        keychain.failure = nil
        manager.protectedDataBecameAvailable()
        XCTAssertEqual(manager.state, .signedIn(user))
        XCTAssertEqual(manager.target, .cloud(.eu), "the session's own server wins")
    }

    func testInstallCheckRunsAfterUnlockAndDropsALeftoverSession() throws {
        let keychain: InMemoryKeychain = InMemoryKeychain()
        let vault: SessionVault = SessionVault(keychain: keychain)
        let user: SessionUser = SessionUser(id: "u", email: "a@b.co", name: nil, locale: "ru", timezone: "UTC")
        try vault.save(StoredSession(user: user, tokens: MobileTokens(accessToken: "old", refreshToken: "r", expiresIn: 1), savedAt: Date(), serverTarget: "cloud:ru"))
        let defaults: UserDefaults = freshDefaults()
        let fake: FakeDozorSource = FakeDozorSource()
        let early: SessionManager = SessionManager(vault: vault, defaults: defaults, initialTarget: .cloud(.ru), protectedDataAvailable: false) { (_: ServerTarget) -> DozorSource in fake }
        XCTAssertFalse(defaults.bool(forKey: SessionManager.installMarkerKey))
        early.protectedDataBecameAvailable()
        XCTAssertEqual(early.state, .signedOut)
        XCTAssertNil(vault.load())
        XCTAssertTrue(defaults.bool(forKey: SessionManager.installMarkerKey))
    }

    func testProtectedDataUnavailableSkipsTheInstallCheck() throws {
        let keychain: InMemoryKeychain = InMemoryKeychain()
        let vault: SessionVault = SessionVault(keychain: keychain)
        let user: SessionUser = SessionUser(id: "u", email: "a@b.co", name: nil, locale: "ru", timezone: "UTC")
        try vault.save(StoredSession(user: user, tokens: MobileTokens(accessToken: "keep", refreshToken: "r", expiresIn: 1), savedAt: Date(), serverTarget: "cloud:ru"))
        let defaults: UserDefaults = freshDefaults()
        let fake: FakeDozorSource = FakeDozorSource()
        let early: SessionManager = SessionManager(vault: vault, defaults: defaults, initialTarget: .cloud(.ru), protectedDataAvailable: false) { (_: ServerTarget) -> DozorSource in fake }
        XCTAssertEqual(early.state, .signedIn(user))
        XCTAssertFalse(defaults.bool(forKey: SessionManager.installMarkerKey))
        XCTAssertEqual(vault.accessToken(), "keep")
    }

    func testVaultReadDistinguishesNoneUnavailableAndCorrupt() throws {
        let keychain: InMemoryKeychain = InMemoryKeychain()
        let vault: SessionVault = SessionVault(keychain: keychain)
        XCTAssertEqual(vault.read(), SessionVault.ReadResult.none)
        keychain.failure = .unexpectedStatus(-25308)
        XCTAssertEqual(vault.read(), SessionVault.ReadResult.unavailable)
        keychain.failure = nil
        try keychain.set(Data("garbage".utf8), forKey: SessionVault.itemKey)
        XCTAssertEqual(vault.read(), SessionVault.ReadResult.none)
        XCTAssertNil(try keychain.data(forKey: SessionVault.itemKey))
    }

    func testRestoredSessionKeepsItsOwnServerEvenIfDefaultsChanged() async throws {
        let keychain: InMemoryKeychain = InMemoryKeychain()
        let defaults: UserDefaults = freshDefaults()
        let fake: FakeDozorSource = FakeDozorSource()
        let first: SessionManager = makeManager(SessionVault(keychain: keychain), fake: fake, defaults: defaults)
        first.select(target: .cloud(.eu))
        try first.complete(try await signInResponse(fake))
        defaults.set(ServerTarget.cloud(.ru).storageValue, forKey: SessionManager.targetDefaultsKey)
        let relaunched: SessionManager = SessionManager(vault: SessionVault(keychain: keychain), defaults: defaults, initialTarget: .cloud(.ru)) { (_: ServerTarget) -> DozorSource in fake }
        XCTAssertEqual(relaunched.target, .cloud(.eu))
    }

    func testExpiryOnlyForTheCurrentToken() async throws {
        let keychain: InMemoryKeychain = InMemoryKeychain()
        let fake: FakeDozorSource = FakeDozorSource()
        let vault: SessionVault = SessionVault(keychain: keychain)
        let manager: SessionManager = makeManager(vault, fake: fake)
        let response: SessionResponse = try await signInResponse(fake)
        try manager.complete(response)
        manager.expireSession(rejectedTokenHash: "some-old-token".hashValue)
        XCTAssertEqual(manager.state, .signedIn(response.user))
        manager.expireSession(rejectedTokenHash: nil)
        XCTAssertEqual(manager.state, .signedIn(response.user))
        let current: String = try XCTUnwrap(vault.accessToken())
        manager.expireSession(rejectedTokenHash: current.hashValue)
        XCTAssertEqual(manager.state, .signedOut)
        XCTAssertNil(vault.load())
    }

    func testNotificationWithCurrentTokenHashSignsOut() async throws {
        let fake: FakeDozorSource = FakeDozorSource()
        let vault: SessionVault = SessionVault(keychain: InMemoryKeychain())
        let manager: SessionManager = makeManager(vault, fake: fake)
        try manager.complete(try await signInResponse(fake))
        let current: String = try XCTUnwrap(vault.accessToken())
        NotificationCenter.default.post(name: .dozorSessionExpired, object: nil, userInfo: [dozorTokenHashKey: current.hashValue])
        try await Task.sleep(nanoseconds: 300_000_000)
        XCTAssertEqual(manager.state, .signedOut)
    }

    func testServerCannotBeChangedWhileSignedIn() async throws {
        let fake: FakeDozorSource = FakeDozorSource()
        let manager: SessionManager = makeManager(SessionVault(keychain: InMemoryKeychain()), fake: fake)
        try manager.complete(try await signInResponse(fake))
        manager.select(target: .cloud(.eu))
        XCTAssertEqual(manager.target, .cloud(.ru))
    }
}

@MainActor
final class AuthViewModelTests: XCTestCase {
    private func makeVM(_ fake: FakeDozorSource) -> AuthViewModel {
        let defaults: UserDefaults = UserDefaults(suiteName: "dev.dozor.tests." + UUID().uuidString)!
        let session: SessionManager = SessionManager(vault: SessionVault(keychain: InMemoryKeychain()), defaults: defaults, initialTarget: .cloud(.ru)) { (_: ServerTarget) -> DozorSource in fake }
        return AuthViewModel(session: session)
    }

    func testRetryOfTheSameInputReusesKeyAndChangedInputGetsNewOne() async {
        let fake: FakeDozorSource = FakeDozorSource()
        await fake.setNextError(.offline)
        let vm: AuthViewModel = makeVM(fake)
        vm.email = "demo@dozor.test"
        vm.password = "wrong-password-1"
        await vm.signIn()
        await vm.signIn()
        vm.password = "other-password-22"
        await vm.signIn()
        let keys: [String] = await fake.keys
        XCTAssertEqual(keys.count, 3)
        XCTAssertEqual(keys[0], keys[1])
        XCTAssertNotEqual(keys[1], keys[2])
    }

    func testKeyIsDroppedAfterSuccess() async {
        // Sign-up succeeds, then the same input is submitted again (back to the form): it must be a new action with a new key.
        let fake: FakeDozorSource = FakeDozorSource()
        let vm: AuthViewModel = makeVM(fake)
        vm.email = "fresh@dozor.test"
        vm.password = "a-long-enough-password"
        await vm.signUp()
        await vm.signUp()
        let keys: [String] = await fake.keys
        XCTAssertEqual(keys.count, 2)
        XCTAssertNotEqual(keys[0], keys[1])
    }

    func testKeyIsDroppedAfterDefiniteClientError() async {
        let fake: FakeDozorSource = FakeDozorSource()
        let vm: AuthViewModel = makeVM(fake)
        vm.email = "demo@dozor.test"
        vm.password = "wrong-password-1"
        await vm.signIn() // 401 invalid_credentials: a definite answer
        await vm.signIn()
        let keys: [String] = await fake.keys
        XCTAssertEqual(keys.count, 2)
        XCTAssertNotEqual(keys[0], keys[1])
    }

    func testSubmitWithInvalidInputShowsValidationAndSendsNothing() async {
        let fake: FakeDozorSource = FakeDozorSource()
        let vm: AuthViewModel = makeVM(fake)
        vm.go(.signIn)
        await vm.signIn()
        XCTAssertNotNil(vm.emailError)
        XCTAssertNotNil(vm.passwordError)
        let calls: [String] = await fake.calls
        XCTAssertTrue(calls.isEmpty)
    }
}

final class LocalizationTests: XCTestCase {
    private func keys(_ lang: String) throws -> Set<String> {
        let bundle: Bundle = Bundle(for: SessionManager.self)
        let path: String = try XCTUnwrap(bundle.path(forResource: "Localizable", ofType: "strings", inDirectory: nil, forLocalization: lang))
        let dict: NSDictionary = try XCTUnwrap(NSDictionary(contentsOfFile: path))
        return Set(dict.allKeys.compactMap { $0 as? String })
    }

    func testRussianAndEnglishHaveTheSameKeys() throws {
        let ru: Set<String> = try keys("ru")
        let en: Set<String> = try keys("en")
        XCTAssertFalse(ru.isEmpty)
        XCTAssertEqual(ru, en)
    }

    func testEveryKnownErrorCodeHasAMessage() throws {
        let ru: Set<String> = try keys("ru")
        for code in APIError.knownCodes {
            XCTAssertTrue(ru.contains("error." + code), "missing error." + code)
        }
    }
}
