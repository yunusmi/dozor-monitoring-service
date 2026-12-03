import Foundation

/// The only place that touches URLSession: swapped for a stub in tests.
protocol HTTPTransport: Sendable {
    /// Returns the body (at most `maxBytes`, otherwise throws `APIError.responseTooLarge`) and the response.
    func send(_ request: URLRequest, maxBytes: Int) async throws -> (Data, HTTPURLResponse)
}

/// Refuses every redirect: the 3xx answer is returned as is and mapped to an error, so a token never follows a Location header.
final class NoRedirectDelegate: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

struct URLSessionTransport: HTTPTransport {
    /// One URLSession for the whole app (clients are rebuilt when the server changes).
    static let shared: URLSessionTransport = URLSessionTransport()

    private let session: URLSession

    /// Ephemeral session: no cookies, no disk cache (responses can carry tokens).
    init(requestTimeout: TimeInterval = 15, resourceTimeout: TimeInterval = 30) {
        let config: URLSessionConfiguration = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = requestTimeout
        config.timeoutIntervalForResource = resourceTimeout
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.waitsForConnectivity = false
        self.session = URLSession(configuration: config)
    }

    func send(_ request: URLRequest, maxBytes: Int) async throws -> (Data, HTTPURLResponse) {
        let (bytes, response): (URLSession.AsyncBytes, URLResponse) = try await session.bytes(for: request, delegate: NoRedirectDelegate())
        guard let http: HTTPURLResponse = response as? HTTPURLResponse else { throw APIError.invalidResponse }
        if http.expectedContentLength > Int64(maxBytes) { throw APIError.responseTooLarge }
        var data: Data = Data()
        for try await byte in bytes {
            data.append(byte)
            if data.count > maxBytes { throw APIError.responseTooLarge }
        }
        return (data, http)
    }
}
