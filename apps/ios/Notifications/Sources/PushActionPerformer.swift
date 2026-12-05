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
/// 0. Only for the account this phone is registered for, and only for a notification delivered after that registration
///    (`PushOwnerGuard`). A page of a previous account (or of another server) is never acted on. A phone where nobody is signed in,
///    or whose Keychain cannot be read yet, never acts either.
/// 1. With the action token of the push (`Authorization: Bearer dz_ack_...`).
/// 2. A refused token (any 401: used, expired, another incident) falls back to the signed-in session, with the SAME
///    Idempotency-Key: if the first try was applied and only its answer got lost, the repeat is a no-op on the server.
/// 3. A failure that may pass (no network, timeout, 5xx, 429) is repeated once with the same credential and key; then the
///    action is reported as not sent (no fallback: the server would answer the session the same way).
/// 4. A definite refusal (403, 404, 409, ...) ends it. The server has used the token by then; there is nothing to fall back for.
///
/// Everything (tries, the pause, the fallback) fits in one deadline of 25 s: iOS gives a background action about 30 s.
struct PushActionPerformer: Sendable {
    /// Longest single try.
    static let defaultTimeout: TimeInterval = 10
    /// The whole action, from the first try to the last answer.
    static let defaultDeadline: TimeInterval = 25
    /// A try is not started with less time than this left.
    static let minTryTime: TimeInterval = 2
    static let maxTries: Int = 2
    /// Pause before the repeat of a retryable failure.
    static let retryPause: TimeInterval = 1.5

    let transport: HTTPTransport
    let lookup: @Sendable () async -> PushActionContext
    var allowInsecureHTTP: Bool = BuildConfig.isDebug
    var timeout: TimeInterval = PushActionPerformer.defaultTimeout
    var deadline: TimeInterval = PushActionPerformer.defaultDeadline
    var clock: DozorClock = DozorClock.system
    var pause: @Sendable (TimeInterval) async -> Void = { (seconds: TimeInterval) in
        try? await Task.sleep(nanoseconds: UInt64(max(0, seconds) * 1_000_000_000))
    }

    /// The credentials to try, in order. Pure.
    static func credentials(push: IncidentPush, lookup: PushSessionLookup) -> [PushCredential] {
        var list: [PushCredential] = []
        if let token: String = push.actionToken { list.append(.actionToken(token)) }
        if case .signedIn(_, let access, _) = lookup, !access.isEmpty { list.append(.session(access)) }
        return list
    }

    /// `deliveredAt` is `UNNotification.date` of the notification that was pressed.
    func perform(_ action: PushAction, push: IncidentPush, deliveredAt: Date, idempotencyKey: String) async -> PushActionOutcome {
        let context: PushActionContext = await lookup()
        let baseURL: URL
        let owner: String
        switch context.session {
        case .signedOut:
            return .signInNeeded
        case .unavailable:
            return .unavailable
        case .signedIn(let url, _, let current):
            baseURL = url
            owner = current
        }
        guard PushOwnerGuard.allows(currentOwner: owner, registered: context.registered, deliveredAt: deliveredAt) else { return .signInNeeded }
        let request: PushActionRequest = PushActionMapper.request(for: action, push: push)
        let credentials: [PushCredential] = PushActionPerformer.credentials(push: push, lookup: context.session)
        guard !credentials.isEmpty else { return .signInNeeded }
        let client: APIClient = APIClient(
            baseURL: baseURL,
            transport: transport,
            accessToken: { nil },
            allowInsecureHTTP: allowInsecureHTTP,
            timeout: timeout,
            clientHeader: "ios"
        )
        let end: Date = clock.now().addingTimeInterval(deadline)
        for credential: PushCredential in credentials {
            let result: Result<Data, APIError> = await sendWithRetry(client: client, request: request, credential: credential, key: idempotencyKey, end: end)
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

    /// Tries with one credential until success, a failure that is not retryable, `maxTries`, or the deadline.
    /// Out of time before any try: `.timeout` (the action is reported as not sent).
    private func sendWithRetry(client: APIClient, request: PushActionRequest, credential: PushCredential, key: String, end: Date) async -> Result<Data, APIError> {
        var tries: Int = 0
        var last: Result<Data, APIError> = .failure(.timeout)
        while true {
            let left: TimeInterval = end.timeIntervalSince(clock.now())
            guard left >= PushActionPerformer.minTryTime else { return last }
            tries += 1
            last = await send(client: client, request: request, credential: credential, key: key, timeout: min(timeout, left))
            guard case .failure(let error) = last, error.isRetryable, tries < PushActionPerformer.maxTries else { return last }
            guard end.timeIntervalSince(clock.now()) >= PushActionPerformer.retryPause + PushActionPerformer.minTryTime else { return last }
            await pause(PushActionPerformer.retryPause)
        }
    }

    /// One HTTP try. Any 401 reads as `.unauthenticated` (the credential was refused). A refused SESSION token is announced like
    /// `APIClient` does, so a running `SessionManager` signs out; a refused action token is not (it says nothing about the session).
    private func send(client: APIClient, request: PushActionRequest, credential: PushCredential, key: String, timeout: TimeInterval) async -> Result<Data, APIError> {
        let bearer: String
        switch credential {
        case .actionToken(let token): bearer = token
        case .session(let token): bearer = token
        }
        var urlRequest: URLRequest
        do {
            urlRequest = try client.makeRequest(.post, path: request.path, body: request.body, authorized: true, idempotencyKey: key, token: bearer)
        } catch let error as APIError {
            return .failure(error)
        } catch {
            return .failure(.invalidURL)
        }
        urlRequest.timeoutInterval = timeout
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
