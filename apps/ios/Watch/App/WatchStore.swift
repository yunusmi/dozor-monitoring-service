import Foundation
import WatchConnectivity
import WatchKit

/// Watch side of the link (M11): holds the last context from the phone and sends "Беру" to it.
/// WCSession calls the delegate on a background queue; published state is only changed on the main queue.
final class WatchStore: NSObject, ObservableObject, WCSessionDelegate {
    /// What can go wrong with "Беру"; the view shows one alert for it.
    enum Notice: String, Identifiable {
        case phoneUnreachable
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

    var cards: [WatchCard] {
        return WatchLogic.cards(context, localAcks: localAcks)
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
        session.sendMessage(message, replyHandler: { [weak self] (reply: [String: Any]) in
            let outcome: WatchOutcome = WatchCodec.decode(WatchReply.self, from: reply, key: WatchCodec.replyKey)?.outcome ?? .failed
            DispatchQueue.main.async {
                self?.finish(id: id, outcome: outcome)
            }
        }, errorHandler: { [weak self] (_: Error) in
            DispatchQueue.main.async {
                guard let store: WatchStore = self else { return }
                store.sending.remove(id)
                store.notice = .phoneUnreachable
            }
        })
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

    private func receive(_ dictionary: [String: Any]) {
        guard let decoded: WatchContext = WatchCodec.decode(WatchContext.self, from: dictionary, key: WatchCodec.contextKey) else { return }
        DispatchQueue.main.async { [weak self] in
            self?.apply(decoded)
        }
    }

    // MARK: WCSessionDelegate

    func session(_ session: WCSession, activationDidCompleteWith activationState: WCSessionActivationState, error: Error?) {
        if activationState == .activated {
            receive(session.receivedApplicationContext)
        }
    }

    func session(_ session: WCSession, didReceiveApplicationContext applicationContext: [String: Any]) {
        receive(applicationContext)
    }
}
