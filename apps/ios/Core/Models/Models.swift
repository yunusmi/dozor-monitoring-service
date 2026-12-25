import Foundation

// Types mirror packages/contracts (auth/index.ts, common/session.ts). Explicit CodingKeys everywhere: no key strategies.
// Responses tolerate extra fields (Decodable ignores them), as released apps must outlive server additions.

enum Region: String, Codable, CaseIterable, Sendable {
    case ru
    case eu

    /// REGION_HOSTS in packages/contracts/src/common/regions.ts
    var host: String { "app.dozor.run" }

    /// Keep persisted region keys, even when both point at the same hosted service.
    static var hasRegionChoice: Bool { Set(allCases.map { $0.host }).count > 1 }
}

struct SessionUser: Codable, Equatable, Sendable {
    let id: String
    let email: String
    let name: String?
    let locale: String
    let timezone: String

    enum CodingKeys: String, CodingKey {
        case id, email, name, locale, timezone
    }
}

/// Never printed: the description is redacted so a stray log line or dump cannot leak a token.
struct MobileTokens: Codable, Equatable, Sendable, CustomStringConvertible, CustomDebugStringConvertible {
    let accessToken: String
    let refreshToken: String
    let expiresIn: Int

    enum CodingKeys: String, CodingKey {
        case accessToken = "access_token"
        case refreshToken = "refresh_token"
        case expiresIn = "expires_in"
    }

    var description: String { return "MobileTokens(redacted)" }
    var debugDescription: String { return "MobileTokens(redacted)" }
}

struct SessionResponse: Codable, Equatable, Sendable {
    let user: SessionUser
    /// Present for mobile clients; absent means the server did not treat the call as a mobile one.
    let tokens: MobileTokens?
}

/// `LoginResponse` is `{mfa_required, mfa_ticket}` or a session.
enum LoginOutcome: Equatable, Sendable {
    case mfaRequired(ticket: String)
    case session(SessionResponse)
}

enum MfaFactor: Equatable, Sendable {
    case totp(String)
    case backup(String)
}

// MARK: request bodies

struct SignupRequest: Encodable {
    let email: String
    let password: String
}

struct VerifyEmailRequest: Encodable {
    let email: String
    let code: String
}

struct LoginRequest: Encodable {
    let email: String
    let password: String
}

/// Exactly one of `code` / `backupCode` is set; nil fields are omitted by the synthesized encoder.
struct MfaRequest: Encodable {
    let ticket: String
    let code: String?
    let backupCode: String?

    enum CodingKeys: String, CodingKey {
        case ticket, code
        case backupCode = "backup_code"
    }
}

struct ForgotPasswordRequest: Encodable {
    let email: String
}

// MARK: response bodies

struct LoginResponseDTO: Decodable {
    let mfaRequired: Bool?
    let mfaTicket: String?
    let user: SessionUser?
    let tokens: MobileTokens?

    enum CodingKeys: String, CodingKey {
        case mfaRequired = "mfa_required"
        case mfaTicket = "mfa_ticket"
        case user, tokens
    }

    func outcome() throws -> LoginOutcome {
        if mfaRequired == true {
            guard let ticket: String = mfaTicket, !ticket.isEmpty else { throw APIError.invalidResponse }
            return .mfaRequired(ticket: ticket)
        }
        guard let user: SessionUser = user else { throw APIError.invalidResponse }
        return .session(SessionResponse(user: user, tokens: tokens))
    }
}

/// Subset of `SessionInfo` (me/index.ts) needed to find the current session.
struct SessionInfoDTO: Decodable {
    let id: String
    let current: Bool
}

// MARK: server target

/// M1: app.dozor.run (a region) or a company's own server.
enum ServerTarget: Equatable, Sendable {
    case cloud(Region)
    case custom(URL)

    var baseURL: URL {
        switch self {
        case .cloud(let region):
            return URL(string: "https://" + region.host)!
        case .custom(let url):
            return url
        }
    }

    /// Persisted in UserDefaults (the choice is not secret).
    var storageValue: String {
        switch self {
        case .cloud(let region): return "cloud:" + region.rawValue
        case .custom(let url): return "custom:" + url.absoluteString
        }
    }

    init?(storageValue: String) {
        if storageValue.hasPrefix("cloud:"), let region: Region = Region(rawValue: String(storageValue.dropFirst(6))) {
            self = .cloud(region)
        } else if storageValue.hasPrefix("custom:"), let url: URL = URL(string: String(storageValue.dropFirst(7))), url.host != nil {
            self = .custom(url)
        } else {
            return nil
        }
    }
}

enum BuildConfig {
    static let isDebug: Bool = {
        #if DEBUG
        return true
        #else
        return false
        #endif
    }()

    /// Debug builds default to the LOCAL backend (host:port from Info.plist DozorDebugHost); release goes to app.dozor.run.
    static var defaultTarget: ServerTarget {
        if isDebug {
            let host: String = (Bundle.main.object(forInfoDictionaryKey: "DozorDebugHost") as? String) ?? "127.0.0.1:3000"
            if let url: URL = URL(string: "http://" + host), url.host != nil {
                return .custom(url)
            }
        }
        return .cloud(.ru)
    }
}
