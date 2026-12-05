import Foundation

/// The bearer of one try.
enum PushCredential: Equatable, Sendable {
    /// The one-time `dz_ack_` token of the push.
    case actionToken(String)
    /// The access token of the signed-in session.
    case session(String)
}

/// Runs a notification action without the app on screen (T-054):
///
/// 1. With the action token of the push (`Authorization: Bearer dz_ack_...`). It works also when the session is unreadable
///    (before the first unlock, the server is then the one the device registered with).
/// 2. A refused token (any 401: used, expired, another incident) falls back to the signed-in session, with the SAME
///    Idempotency-Key: if the first try was applied and only its answer got lost, the repeat is a no-op on the server.
/// 3. A failure that may pass (no network, timeout, 5xx, 429) is repeated once with the same credential and key; then the
///    action is reported as not sent (no fallback: the server would answer the session the same way).
/// 4. A definite refusal (403, 404, 409, ...) ends it. The server has used the token by then; there is nothing to fall back for.
///
/// A phone where nobody is signed in never acts, even with a valid token: the person left this phone.
struct PushActionPerformer: Sendable {
    static let defaultTimeout: TimeInterval = 10
    static let maxTries: Int = 2
    /// Pause before the repeat of a retryable failure. iOS gives a background action about 30 s in total.
    static let retryPause: UInt64 = 1_500_000_000

    let transport: HTTPTransport
    let lookup: @Sendable () async -> PushSessionLookup
    var allowInsecureHTTP: Bool = BuildConfig.isDebug
    var timeout: TimeInterval = PushActionPerformer.defaultTimeout
    var pause: @Sendable (UInt64) async -> Void = { (nanoseconds: UInt64) in try? await Task.sleep(nanoseconds: nanoseconds) }

    /// The credentials to try, in order. Pure.
    static func credentials(push: IncidentPush, lookup: PushSessionLookup) -> [PushCredential] {
        var list: [PushCredential] = []
        if let token: String = push.actionToken { list.append(.actionToken(token)) }
        if case .signedIn(_, let access, _) = lookup, !access.isEmpty { list.append(.session(access)) }
        return list
    }

    func perform(_ action: PushAction, push: IncidentPush, idempotencyKey: String) async -> PushActionOutcome {
        let session: PushSessionLookup = await lookup()
        if case .signedOut = session { return .signInNeeded }
        guard let baseURL: URL = session.baseURL else { return .unavailable }
        let request: PushActionRequest = PushActionMapper.request(for: action, push: push)
        let credentials: [PushCredential] = PushActionPerformer.credentials(push: push, lookup: session)
        guard !credentials.isEmpty else { return .signInNeeded }
        let client: APIClient = APIClient(
            baseURL: baseURL,
            transport: transport,
            accessToken: { nil },
            allowInsecureHTTP: allowInsecureHTTP,
            timeout: timeout,
            clientHeader: "ios"
        )
        for credential: PushCredential in credentials {
            let result: Result<Data, APIError> = await sendWithRetry(client: client, request: request, credential: credential, key: idempotencyKey)
            switch result {
            case .success(let data):
                // A 2xx is enough: an answer that cannot be read does not undo an applied action.
                return .done(try? APIClient.decode(Incident.self, from: data))
            case .failure(let error):
                if error == .unauthenticated { continue }
                // Cancelled (iOS ended the background time): the outcome is unknown, like a timeout.
                return error.isRetryable || error == .cancelled ? .notSent(error) : .refused(error)
            }
        }
        return .signInNeeded
    }

    private func sendWithRetry(client: APIClient, request: PushActionRequest, credential: PushCredential, key: String) async -> Result<Data, APIError> {
        var tries: Int = 0
        while true {
            tries += 1
            let result: Result<Data, APIError> = await send(client: client, request: request, credential: credential, key: key)
            guard case .failure(let error) = result, error.isRetryable, tries < PushActionPerformer.maxTries else { return result }
            await pause(PushActionPerformer.retryPause)
        }
    }

    /// One HTTP try. Any 401 reads as `.unauthenticated` (the credential was refused). A refused SESSION token is announced like
    /// `APIClient` does, so a running `SessionManager` signs out; a refused action token is not (it says nothing about the session).
    private func send(client: APIClient, request: PushActionRequest, credential: PushCredential, key: String) async -> Result<Data, APIError> {
        let bearer: String
        switch credential {
        case .actionToken(let token): bearer = token
        case .session(let token): bearer = token
        }
        let urlRequest: URLRequest
        do {
            urlRequest = try client.makeRequest(.post, path: request.path, body: request.body, authorized: true, idempotencyKey: key, token: bearer)
        } catch let error as APIError {
            return .failure(error)
        } catch {
            return .failure(.invalidURL)
        }
        let answer: (Data, HTTPURLResponse)
        do {
            answer = try await transport.send(urlRequest, maxBytes: client.maxResponseBytes)
        } catch {
            return .failure(APIError.from(transportError: error))
        }
        let status: Int = answer.1.statusCode
        if (200...299).contains(status) { return .success(answer.0) }
        if status == 401 {
            if case .session(let token) = credential {
                NotificationCenter.default.post(name: .dozorSessionExpired, object: nil, userInfo: [dozorTokenHashKey: token.hashValue])
            }
            return .failure(.unauthenticated)
        }
        return .failure(APIError.from(status: status, data: answer.0, retryAfter: answer.1.value(forHTTPHeaderField: "Retry-After")))
    }
}
