import Foundation
import WatchConnectivity

/// iPhone side of the watch link (M11). App target only.
///
/// Sends the latest `WatchContext` as the application context (the watch always gets the newest one, also when it was asleep),
/// and answers the watch's commands through `handler`. No handler (signed out, incidents screen not created yet) answers
/// `signedOut` / `unavailable`, so the watch can tell the person to open the phone.
/// WCSession calls the delegate on a background queue: state is behind a lock, the handler runs on the main actor.
final class PhoneWatchBridge: NSObject, WCSessionDelegate, @unchecked Sendable {
    typealias Handler = @MainActor (WatchCommand) async -> WatchReply

    static let shared: PhoneWatchBridge = PhoneWatchBridge()

    private let lock: NSLock = NSLock()
    private var handler: Handler? = nil
    /// Set only by an explicit sign-out; until then a missing handler reads as "unavailable" (for example a background launch).
    private var knownSignedOut: Bool = false
    private var lastContext: WatchContext? = nil
    private var activationRequested: Bool = false

    /// Starts the session once. Safe to call many times; a no-op on devices without watch support (iPad).
    func activate() {
        guard WCSession.isSupported() else { return }
        lock.lock()
        let first: Bool = !activationRequested
        activationRequested = true
        lock.unlock()
        guard first else { return }
        let session: WCSession = WCSession.default
        session.delegate = self
        session.activate()
    }

    /// Who answers the watch's commands. Nil while signed out.
    func setHandler(_ newHandler: Handler?, signedIn isSignedIn: Bool) {
        lock.lock()
        handler = newHandler
        knownSignedOut = !isSignedIn
        lock.unlock()
    }

    /// Remembers the context and sends it when the session is ready. A context equal to the last one is not sent again.
    func publish(_ context: WatchContext) {
        lock.lock()
        let same: Bool = lastContext == context
        lastContext = context
        lock.unlock()
        if !same { send(context) }
    }

    private func send(_ context: WatchContext) {
        guard WCSession.isSupported() else { return }
        let session: WCSession = WCSession.default
        guard session.activationState == .activated, session.isPaired, session.isWatchAppInstalled else { return }
        let payload: [String: Any] = WatchCodec.message(context, key: WatchCodec.contextKey)
        guard !payload.isEmpty else { return }
        // Fails only when the payload is too large or the session is not ready; the next publish tries again.
        try? session.updateApplicationContext(payload)
    }

    private func resendLast() {
        lock.lock()
        let pending: WatchContext? = lastContext
        lock.unlock()
        if let context: WatchContext = pending { send(context) }
    }

    // MARK: WCSessionDelegate

    func session(_ session: WCSession, activationDidCompleteWith activationState: WCSessionActivationState, error: Error?) {
        if activationState == .activated { resendLast() }
    }

    func sessionDidBecomeInactive(_ session: WCSession) {}

    /// The person switched to another watch: activate again for the new one.
    func sessionDidDeactivate(_ session: WCSession) {
        session.activate()
    }

    func sessionWatchStateDidChange(_ session: WCSession) {
        resendLast()
    }

    func session(_ session: WCSession, didReceiveMessage message: [String: Any], replyHandler: @escaping ([String: Any]) -> Void) {
        guard let command: WatchCommand = WatchCodec.decode(WatchCommand.self, from: message, key: WatchCodec.commandKey) else {
            replyHandler(WatchCodec.message(WatchReply(outcome: .failed), key: WatchCodec.replyKey))
            return
        }
        lock.lock()
        let current: Handler? = handler
        let signedOut: Bool = knownSignedOut
        lock.unlock()
        guard let run: Handler = current else {
            let outcome: WatchOutcome = signedOut ? .signedOut : .unavailable
            replyHandler(WatchCodec.message(WatchReply(outcome: outcome), key: WatchCodec.replyKey))
            return
        }
        Task { @MainActor in
            let reply: WatchReply = await run(command)
            replyHandler(WatchCodec.message(reply, key: WatchCodec.replyKey))
        }
    }

    /// A message without a reply handler is not part of the protocol: ignored.
    func session(_ session: WCSession, didReceiveMessage message: [String: Any]) {}
}
