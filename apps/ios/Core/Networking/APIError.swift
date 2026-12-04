import Foundation

/// Everything the client can fail with. Clients switch on the server `code`, never on `message` (contracts/common/errors.ts).
enum APIError: Error, Equatable, Sendable {
    case server(status: Int, code: String, message: String, field: String?)
    case unauthenticated
    case rateLimited(retryAfter: TimeInterval?)
    case offline
    case timeout
    case responseTooLarge
    case invalidResponse
    case invalidURL
    case insecureTransport
    case cancelled
    case transport

    /// Server error code, if this is a server error.
    var code: String? {
        if case .server(_, let code, _, _) = self { return code }
        return nil
    }

    /// Localization key of the user-facing message (Localizable.strings). Unknown codes fall back to a generic one.
    var messageKey: String {
        switch self {
        case .unauthenticated: return "error.unauthenticated"
        case .rateLimited: return "error.rate_limited"
        case .offline: return "error.offline"
        case .timeout: return "error.timeout"
        case .insecureTransport: return "error.insecure"
        case .server(let status, let code, _, _):
            if APIError.knownCodes.contains(code) { return "error." + code }
            return status >= 500 ? "error.unavailable" : "error.generic"
        case .responseTooLarge, .invalidResponse, .invalidURL, .cancelled, .transport:
            return "error.generic"
        }
    }

    /// Codes that have a dedicated translated message.
    static let knownCodes: Set<String> = [
        "validation_failed", "invalid_credentials", "invalid_code", "code_expired", "account_locked",
        "email_not_verified", "email_taken", "password_weak", "password_leaked", "token_invalid",
        "token_expired", "unavailable", "forbidden", "region_mismatch", "conflict", "not_found", "idempotency_in_progress"
    ]

    /// The call may succeed if repeated unchanged (same Idempotency-Key): no connection, timeout, 5xx, 408, 429.
    /// An unreadable answer is not queued (the action may well have been applied). Everything else cannot be helped by repeating.
    var isRetryable: Bool {
        switch self {
        case .offline, .timeout, .transport, .rateLimited:
            return true
        case .server(let status, _, _, _):
            return status >= 500 || status == 408
        case .unauthenticated, .invalidURL, .insecureTransport, .cancelled, .invalidResponse, .responseTooLarge:
            return false
        }
    }

    /// The server really answered with a failure that may pass (5xx, 408, 429). Only these count toward a queued action's attempt cap:
    /// "no connection", a timeout or a cancelled request say nothing about the action and never use attempts up.
    var isServerSideRetryable: Bool {
        switch self {
        case .rateLimited: return true
        case .server(let status, _, _, _): return status >= 500 || status == 408
        default: return false
        }
    }

    /// A definite client error (4xx other than 408/429): the idempotency key of that action is dropped.
    var isDefiniteClientError: Bool {
        if case .server(let status, _, _, _) = self { return status >= 400 && status < 500 && status != 408 && status != 429 }
        if case .unauthenticated = self { return true }
        return false
    }

    private struct Envelope: Decodable {
        struct Body: Decodable {
            let code: String
            let message: String?
            let field: String?
        }
        let error: Body
    }

    /// Maps an HTTP failure (status outside 2xx) and its body to an `APIError`.
    /// `retryAfter` is the raw `Retry-After` header value (seconds), if any.
    static func from(status: Int, data: Data, retryAfter: String?) -> APIError {
        let parsed: Envelope? = try? JSONDecoder().decode(Envelope.self, from: data)
        let code: String? = parsed?.error.code
        if status == 429 || code == "rate_limited" {
            return .rateLimited(retryAfter: retryAfter.flatMap { TimeInterval($0.trimmingCharacters(in: .whitespaces)) })
        }
        if status == 401 && (parsed == nil || code == "unauthenticated" || code == "token_expired") {
            return .unauthenticated
        }
        if let parsed: Envelope = parsed {
            return .server(status: status, code: parsed.error.code, message: parsed.error.message ?? "", field: parsed.error.field)
        }
        return .server(status: status, code: status >= 500 ? "internal" : "unknown", message: "", field: nil)
    }

    /// Maps a URLSession/transport failure.
    static func from(transportError error: Error) -> APIError {
        if let api: APIError = error as? APIError { return api }
        if error is CancellationError { return .cancelled }
        if let url: URLError = error as? URLError {
            switch url.code {
            case .timedOut: return .timeout
            case .cancelled: return .cancelled
            case .notConnectedToInternet, .networkConnectionLost, .cannotConnectToHost, .cannotFindHost,
                 .dnsLookupFailed, .dataNotAllowed, .internationalRoamingOff:
                return .offline
            case .appTransportSecurityRequiresSecureConnection:
                return .insecureTransport
            default: return .transport
            }
        }
        return .transport
    }
}
