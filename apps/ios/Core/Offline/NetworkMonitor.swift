import Foundation
import Network

/// Calls `onRestored` every time the device goes from "no usable network" to "usable network" (and once at start if it is usable).
/// NWPathMonitor delivers on its own serial queue, so `wasSatisfied` is only touched there.
final class NetworkMonitor: @unchecked Sendable {
    private let monitor: NWPathMonitor = NWPathMonitor()
    private let queue: DispatchQueue = DispatchQueue(label: "dev.dozor.network-monitor")
    private var wasSatisfied: Bool = false
    private let lock: NSLock = NSLock()
    private var online: Bool = true
    private var started: Bool = false
    /// A cancelled NWPathMonitor cannot be started again: after `stop()` this object is finished.
    private var stopped: Bool = false

    init() {}

    /// Last known state of the network path. True until the monitor has said otherwise (unknown is treated as usable).
    var isOnline: Bool {
        lock.lock(); defer { lock.unlock() }
        return online
    }

    private func setOnline(_ value: Bool) {
        lock.lock(); defer { lock.unlock() }
        online = value
    }

    func start(onRestored: @escaping @Sendable () -> Void) {
        guard !started, !stopped else { return }
        started = true
        monitor.pathUpdateHandler = { [weak self] (path: NWPath) in
            guard let self = self else { return }
            let satisfied: Bool = path.status == .satisfied
            let restored: Bool = satisfied && !self.wasSatisfied
            self.wasSatisfied = satisfied
            self.setOnline(satisfied)
            if restored { onRestored() }
        }
        monitor.start(queue: queue)
    }

    func stop() {
        guard !stopped else { return }
        stopped = true
        started = false
        monitor.cancel()
    }
}
