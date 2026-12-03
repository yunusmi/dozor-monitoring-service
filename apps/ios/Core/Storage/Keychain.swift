import Foundation
import Security

enum KeychainError: Error, Equatable {
    case unexpectedStatus(OSStatus)
}

/// Seam over the Keychain so storage logic is testable without the system keychain.
protocol KeychainStoring: Sendable {
    func set(_ data: Data, forKey key: String) throws
    func data(forKey key: String) throws -> Data?
    func remove(forKey key: String) throws
}

/// Generic-password items, readable after the first unlock and never migrated to another device or backup.
struct SystemKeychain: KeychainStoring {
    let service: String

    init(service: String = "dev.dozor.app") {
        self.service = service
    }

    private func baseQuery(_ key: String) -> [String: Any] {
        return [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key
        ]
    }

    func set(_ data: Data, forKey key: String) throws {
        let attributes: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        ]
        let updateStatus: OSStatus = SecItemUpdate(baseQuery(key) as CFDictionary, attributes as CFDictionary)
        if updateStatus == errSecSuccess { return }
        guard updateStatus == errSecItemNotFound else { throw KeychainError.unexpectedStatus(updateStatus) }
        var addQuery: [String: Any] = baseQuery(key)
        addQuery.merge(attributes) { _, new in new }
        let addStatus: OSStatus = SecItemAdd(addQuery as CFDictionary, nil)
        guard addStatus == errSecSuccess else { throw KeychainError.unexpectedStatus(addStatus) }
    }

    func data(forKey key: String) throws -> Data? {
        var query: [String: Any] = baseQuery(key)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status: OSStatus = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess else { throw KeychainError.unexpectedStatus(status) }
        return result as? Data
    }

    func remove(forKey key: String) throws {
        let status: OSStatus = SecItemDelete(baseQuery(key) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw KeychainError.unexpectedStatus(status) }
    }
}

/// For tests, previews and the demo mode: nothing touches the device keychain.
final class InMemoryKeychain: KeychainStoring, @unchecked Sendable {
    private let lock: NSLock = NSLock()
    private var items: [String: Data] = [:]
    private var forcedFailure: KeychainError?
    /// Tests can force a failure. Read and written under the lock.
    var failure: KeychainError? {
        get { lock.lock(); defer { lock.unlock() }; return forcedFailure }
        set { lock.lock(); defer { lock.unlock() }; forcedFailure = newValue }
    }

    init() {}

    func set(_ data: Data, forKey key: String) throws {
        lock.lock(); defer { lock.unlock() }
        if let failure: KeychainError = forcedFailure { throw failure }
        items[key] = data
    }

    func data(forKey key: String) throws -> Data? {
        lock.lock(); defer { lock.unlock() }
        if let failure: KeychainError = forcedFailure { throw failure }
        return items[key]
    }

    func remove(forKey key: String) throws {
        lock.lock(); defer { lock.unlock() }
        if let failure: KeychainError = forcedFailure { throw failure }
        items[key] = nil
    }
}
