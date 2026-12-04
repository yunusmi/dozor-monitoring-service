import Foundation
import WatchConnectivity
import WatchKit

/// Watch side of the link (M11): holds the last context from the phone and sends "Беру" to it.
/// Main actor: published state and haptics live here. WCSession calls the delegate on a background queue, so the
/// delegate methods are `nonisolated` and hop to the main actor with already decoded (Sendable) values.
@MainActor
final class WatchStore: NSObject, ObservableObject, WCSessionDelegate {
    /// What the view tells the person after "Беру" or "Открыть на iPhone"; one alert at a time.
    enum Notice: String, Identifiable {
        /// The phone could not be reached: the command was not delivered.
        case phoneUnreachable
        /// The command may have been delivered but no answer came in time: the incident may be taken already.
        case noReply
        case queued
        case failed
        case signedOut
        case unavailable
        case openOnPhone

        var id: String { return rawValue }
    }

    @Published private(set) var context: WatchContext? = nil
    /// Incidents with a "Беру" in flight.
    @Published private(set) var sending: Set<String> = []
    /// Taken from this watch, not yet confirmed by a context from the phone.
    @Published private(set) var localAcks: Set<String> = []
    @Published var notice: Notice? = nil

    private var activated: Bool = false

    func activate() {
        guard !activated, WCSession.isSupported() else { return }
        activated = true
        let session: WCSession = WCSession.default
        session.delegate = self
        session.activate()
    }

    var screen: WatchScreen {
        return WatchLogic.screen(context, localAcks: localAcks)
    }

    /// Asks the phone to take the incident. The phone runs the same action as its own button (offline queue included).
    func take(_ incident: WatchIncident) {
        guard !sending.contains(incident.id) else { return }
        let session: WCSession = WCSession.default
        guard session.activationState == .activated, session.isReachable else {
            notice = .phoneUnreachable
            return
        }
        let id: String = incident.id
        sending.insert(id)
        let message: [String: Any] = WatchCodec.message(WatchCommand(kind: .ack, incidentID: id), key: WatchCodec.commandKey)
        session.sendMessage(message, replyHandler: { @Sendable [weak self] (reply: [String: Any]) in
            let outcome: WatchOutcome = WatchCodec.decode(WatchReply.self, from: reply, key: WatchCodec.replyKey)?.outcome ?? .failed
            Task { @MainActor in
                self?.finish(id: id, outcome: outcome)
            }
        }, errorHandler: { @Sendable [weak self] (error: Error) in
            let delivered: Bool = WatchStore.mayHaveBeenDelivered(error)
            Task { @MainActor in
                guard let store: WatchStore = self else { return }
                store.sending.remove(id)
                store.notice = delivered ? .noReply : .phoneUnreachable
            }
        })
    }

    /// Only errors that mean "never sent" may say so. A reply timeout (or anything unknown) can follow a delivered command:
    /// the phone may still take the incident, so the watch must not claim it failed.
    nonisolated static func mayHaveBeenDelivered(_ error: Error) -> Bool {
        guard let wcError: WCError = error as? WCError else { return true }
        switch wcError.code {
        case .notReachable, .deviceNotPaired, .watchAppNotInstalled, .sessionNotActivated, .sessionNotSupported:
            return false
        default:
            return true
        }
    }

    private func finish(id: String, outcome: WatchOutcome) {
        sending.remove(id)
        switch outcome {
        case .done:
            localAcks.insert(id)
            WKInterfaceDevice.current().play(.success)
        case .queued:
            localAcks.insert(id)
            notice = .queued
        case .failed:
            notice = .failed
            WKInterfaceDevice.current().play(.failure)
        case .signedOut:
            notice = .signedOut
        case .unavailable:
            notice = .unavailable
        }
    }

    func showOpenOnPhone() {
        notice = .openOnPhone
    }

    private func apply(_ newContext: WatchContext) {
        let fresh: [String] = WatchLogic.newCritical(old: context, new: newContext)
        // No tap on the first context after launch: that is not news.
        let hadContext: Bool = context != nil
        context = newContext
        localAcks = WatchLogic.pendingAcks(localAcks, after: newContext)
        if hadContext && !fresh.isEmpty {
            WKInterfaceDevice.current().play(.notification)
        }
    }

    nonisolated private func receive(_ dictionary: [String: Any]) {
        guard let decoded: WatchContext = WatchCodec.decode(WatchContext.self, from: dictionary, key: WatchCodec.contextKey) else { return }
        Task { @MainActor [weak self] in
            self?.apply(decoded)
        }
    }

    // MARK: WCSessionDelegate

    nonisolated func session(_ session: WCSession, activationDidCompleteWith activationState: WCSessionActivationState, error: Error?) {
        if activationState == .activated {
            receive(session.receivedApplicationContext)
        }
    }

    nonisolated func session(_ session: WCSession, didReceiveApplicationContext applicationContext: [String: Any]) {
        receive(applicationContext)
    }
}
