import XCTest
@testable import Dozor

final class StorageTests: XCTestCase {
    private let user: SessionUser = SessionUser(id: "u1", email: "a@b.co", name: nil, locale: "ru", timezone: "UTC")
    private let tokens: MobileTokens = MobileTokens(accessToken: "acc", refreshToken: "ref", expiresIn: 900)

    // MARK: keychain wrapper behind the protocol

    func testInMemoryKeychainRoundTrip() throws {
        let keychain: KeychainStoring = InMemoryKeychain()
        XCTAssertNil(try keychain.data(forKey: "k"))
        try keychain.set(Data([1, 2, 3]), forKey: "k")
        XCTAssertEqual(try keychain.data(forKey: "k"), Data([1, 2, 3]))
        try keychain.set(Data([9]), forKey: "k")
        XCTAssertEqual(try keychain.data(forKey: "k"), Data([9]))
        try keychain.remove(forKey: "k")
        XCTAssertNil(try keychain.data(forKey: "k"))
        XCTAssertNoThrow(try keychain.remove(forKey: "k"))
    }

    /// Talks to the real keychain of the simulator with a throwaway service name.
    func testSystemKeychainRoundTrip() throws {
        let keychain: SystemKeychain = SystemKeychain(service: "dev.dozor.tests." + UUID().uuidString)
        defer { try? keychain.remove(forKey: "k") }
        XCTAssertNil(try keychain.data(forKey: "k"))
        try keychain.set(Data("one".utf8), forKey: "k")
        try keychain.set(Data("two".utf8), forKey: "k")
        XCTAssertEqual(try keychain.data(forKey: "k"), Data("two".utf8))
        try keychain.remove(forKey: "k")
        XCTAssertNil(try keychain.data(forKey: "k"))
    }

    // MARK: token storage

    func testVaultSaveLoadClear() throws {
        let vault: SessionVault = SessionVault(keychain: InMemoryKeychain())
        XCTAssertNil(vault.load())
        try vault.save(StoredSession(user: user, tokens: tokens, savedAt: Date(timeIntervalSince1970: 1), serverTarget: "cloud:ru"))
        XCTAssertEqual(vault.load()?.user, user)
        XCTAssertEqual(vault.accessToken(), "acc")
        vault.clear()
        XCTAssertNil(vault.load())
        XCTAssertNil(vault.accessToken())
    }

    func testVaultDropsCorruptItem() throws {
        let keychain: InMemoryKeychain = InMemoryKeychain()
        try keychain.set(Data("garbage".utf8), forKey: SessionVault.itemKey)
        let vault: SessionVault = SessionVault(keychain: keychain)
        XCTAssertNil(vault.load())
        XCTAssertNil(try keychain.data(forKey: SessionVault.itemKey))
    }

    func testVaultSurvivesKeychainFailureOnLoad() {
        let keychain: InMemoryKeychain = InMemoryKeychain()
        keychain.failure = .unexpectedStatus(-1)
        XCTAssertNil(SessionVault(keychain: keychain).load())
    }

    func testVaultSaveReportsKeychainFailure() {
        let keychain: InMemoryKeychain = InMemoryKeychain()
        keychain.failure = .unexpectedStatus(-25308)
        let vault: SessionVault = SessionVault(keychain: keychain)
        XCTAssertThrowsError(try vault.save(StoredSession(user: user, tokens: tokens, savedAt: Date(), serverTarget: "cloud:ru")))
    }

    // MARK: server target persistence

    func testServerTargetStorageRoundTrip() {
        let targets: [ServerTarget] = [.cloud(.ru), .cloud(.eu), .custom(URL(string: "https://monitoring.example.com")!)]
        for target in targets {
            XCTAssertEqual(ServerTarget(storageValue: target.storageValue), target)
        }
        XCTAssertNil(ServerTarget(storageValue: "nonsense"))
        XCTAssertEqual(ServerTarget.cloud(.ru).baseURL.absoluteString, "https://app.dozor.run")
        XCTAssertEqual(ServerTarget.cloud(.eu).baseURL.absoluteString, "https://app.dozor.run")
    }
}
