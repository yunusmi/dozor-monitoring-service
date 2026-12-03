import Foundation
import Network

/// Calls `onRestored` every time the device goes from "no usable network" to "usable network" (and once at start if it is usable).
/// NWPathMonitor delivers on its own serial queue, so `wasSatisfied` is only touched there.
final class NetworkMonitor: @unchecked Sendable {
    private let monitor: NWPathMonitor = NWPathMonitor()
    private let queue: DispatchQueue = DispatchQueue(label: "dev.dozor.network-monitor")
    private var wasSatisfied: Bool = false
    private var started: Bool = false

    init() {}

    func start(onRestored: @escaping @Sendable () -> Void) {
        guard !started else { return }
        started = true
        monitor.pathUpdateHandler = { [weak self] (path: NWPath) in
            guard let self = self else { return }
            let satisfied: Bool = path.status == .satisfied
            let restored: Bool = satisfied && !self.wasSatisfied
            self.wasSatisfied = satisfied
            if restored { onRestored() }
        }
        monitor.start(queue: queue)
    }

    func stop() {
        guard started else { return }
        started = false
        monitor.cancel()
    }
}
