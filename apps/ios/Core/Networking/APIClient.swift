import Foundation

enum HTTPMethod: String, Sendable {
    case get = "GET"
    case post = "POST"
    case put = "PUT"
    case patch = "PATCH"
    case delete = "DELETE"

    /// Only POST carries an Idempotency-Key (API.md: "для POST").
    var carriesIdempotencyKey: Bool { return self == .post }
}

let dozorTokenHashKey: String = "tokenHash"

extension Notification.Name {
    /// Posted (from any thread) when an authorized call got 401. userInfo[dozorTokenHashKey] is the hash of the access token
    /// that was rejected: the session manager expires the session only if that is still its current token.
    static let dozorSessionExpired = Notification.Name("dev.dozor.sessionExpired")
}

/// Thin JSON client over an `HTTPTransport`. Knows nothing about screens; `HTTPDozorSource` builds the calls.
struct APIClient: Sendable {
    static let defaultMaxResponseBytes: Int = 1_048_576

    let baseURL: URL
    let transport: HTTPTransport
    let accessToken: @Sendable () -> String?
    let makeIdempotencyKey: @Sendable () -> String
    let allowInsecureHTTP: Bool
    let timeout: TimeInterval
    let maxResponseBytes: Int
    let clientHeader: String

    init(
        baseURL: URL,
        transport: HTTPTransport = URLSessionTransport.shared,
        accessToken: @escaping @Sendable () -> String? = { nil },
        makeIdempotencyKey: @escaping @Sendable () -> String = { UUID().uuidString },
        allowInsecureHTTP: Bool = BuildConfig.isDebug,
        timeout: TimeInterval = 15,
        maxResponseBytes: Int = APIClient.defaultMaxResponseBytes,
        clientHeader: String = "ios"
    ) {
        self.baseURL = baseURL
        self.transport = transport
        self.accessToken = accessToken
        self.makeIdempotencyKey = makeIdempotencyKey
        self.allowInsecureHTTP = allowInsecureHTTP
        self.timeout = timeout
        self.maxResponseBytes = maxResponseBytes
        self.clientHeader = clientHeader
    }

    /// Builds the request without sending it (also used by tests to check headers).
    func makeRequest(_ method: HTTPMethod, path: String, body: Data?, authorized: Bool, idempotencyKey: String?, token knownToken: String? = nil) throws -> URLRequest {
        var base: String = baseURL.absoluteString
        while base.hasSuffix("/") { base.removeLast() }
        guard path.hasPrefix("/"), let url: URL = URL(string: base + path) else { throw APIError.invalidURL }
        let scheme: String = url.scheme?.lowercased() ?? ""
        guard scheme == "https" || (scheme == "http" && allowInsecureHTTP) else { throw APIError.insecureTransport }

        var request: URLRequest = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
        request.httpMethod = method.rawValue
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue(clientHeader, forHTTPHeaderField: "X-Dozor-Client")
        if let body: Data = body {
            request.httpBody = body
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        if method.carriesIdempotencyKey {
            request.setValue(idempotencyKey ?? makeIdempotencyKey(), forHTTPHeaderField: "Idempotency-Key")
        }
        if authorized {
            guard let token: String = knownToken ?? accessToken(), !token.isEmpty else { throw APIError.unauthenticated }
            request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
        }
        return request
    }

    /// Sends a call and returns the raw body of a 2xx answer. Any other outcome throws an `APIError`.
    func perform(_ method: HTTPMethod, path: String, body: Data? = nil, authorized: Bool = false, idempotencyKey: String? = nil) async throws -> Data {
        let token: String? = authorized ? accessToken() : nil
        let request: URLRequest = try makeRequest(method, path: path, body: body, authorized: authorized, idempotencyKey: idempotencyKey, token: token)
        let result: (Data, HTTPURLResponse)
        do {
            result = try await transport.send(request, maxBytes: maxResponseBytes)
        } catch {
            throw APIError.from(transportError: error)
        }
        let data: Data = result.0
        let http: HTTPURLResponse = result.1
        if (200...299).contains(http.statusCode) {
            if data.count > maxResponseBytes { throw APIError.responseTooLarge }
            return data
        }
        // On an authorized call any 401 means the token is no longer good, whatever the error code says.
        if http.statusCode == 401 && authorized {
            NotificationCenter.default.post(name: .dozorSessionExpired, object: nil, userInfo: [dozorTokenHashKey: (token ?? "").hashValue])
            throw APIError.unauthenticated
        }
        throw APIError.from(status: http.statusCode, data: data, retryAfter: http.value(forHTTPHeaderField: "Retry-After"))
    }

    func send<Body: Encodable, Response: Decodable>(
        _ method: HTTPMethod, path: String, body: Body, authorized: Bool = false, idempotencyKey: String? = nil, as type: Response.Type
    ) async throws -> Response {
        let encoded: Data
        do {
            encoded = try JSONEncoder().encode(body)
        } catch {
            throw APIError.invalidResponse
        }
        let data: Data = try await perform(method, path: path, body: encoded, authorized: authorized, idempotencyKey: idempotencyKey)
        return try APIClient.decode(type, from: data)
    }

    func sendVoid<Body: Encodable>(_ method: HTTPMethod, path: String, body: Body, authorized: Bool = false, idempotencyKey: String? = nil) async throws {
        let encoded: Data
        do {
            encoded = try JSONEncoder().encode(body)
        } catch {
            throw APIError.invalidResponse
        }
        _ = try await perform(method, path: path, body: encoded, authorized: authorized, idempotencyKey: idempotencyKey)
    }

    func get<Response: Decodable>(path: String, authorized: Bool = true, as type: Response.Type) async throws -> Response {
        let data: Data = try await perform(.get, path: path, authorized: authorized)
        return try APIClient.decode(type, from: data)
    }

    static func decode<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        do {
            return try JSONDecoder().decode(type, from: data)
        } catch {
            throw APIError.invalidResponse
        }
    }
}
