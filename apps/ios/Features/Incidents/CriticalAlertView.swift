import SwiftUI

/// B1: full-screen critical alert. Radial accent glow, the 64 px "Беру" slider, Escalate and Snooze.
/// Snooze mutes only this person's NON-critical notifications (Q-40): the critical alert keeps escalating, and the screen says so.
/// Real push and Critical Alerts (entitlement) are a follow-up: for now the alert opens from the incident list refresh.
@MainActor
struct CriticalAlertView: View {
    static let snoozeMinutes: Int = 10

    @ObservedObject var store: IncidentsStore
    let incident: Incident

    @State private var isBusy: Bool = false
    @State private var resetToken: Int = 0
    @State private var message: String? = nil
    @State private var showMessage: Bool = false

    @MainActor
    init(store: IncidentsStore, incident: Incident) {
        _store = ObservedObject(wrappedValue: store)
        self.incident = incident
    }

    /// The freshest copy (queued actions applied), so the countdown and status follow the list.
    private var current: Incident {
        if let listed: Incident = store.incidents.first(where: { (item: Incident) -> Bool in item.id == incident.id }) {
            return store.displayed(listed)
        }
        return incident
    }

    var body: some View {
        ZStack {
            DZColor.bg.ignoresSafeArea()
            RadialGradient(
                colors: [DZColor.accent.opacity(0.28), DZColor.accent.opacity(0)],
                center: .top,
                startRadius: 0,
                endRadius: 520
            )
            .ignoresSafeArea()
            ScrollView {
                VStack(alignment: .leading, spacing: DZSpace.s8) {
                    HStack(spacing: DZSpace.s4) {
                        PulseDot()
                        Text(L10n.string("incident.alert.kicker") + " · " + current.displayNumber)
                            .font(DZFont.bodySmall)
                            .foregroundColor(DZColor.accent200)
                        Spacer(minLength: 0)
                        // Leaves the alert without acting (the incident stays open and keeps escalating).
                        Button {
                            store.dismissAlert()
                        } label: {
                            Image(systemName: "xmark")
                                .foregroundColor(DZColor.neutral300)
                                .frame(width: DZLayout.minTap, height: DZLayout.minTap)
                        }
                        .accessibilityLabel(Text("incident.alert.close"))
                    }
                    Text(current.title)
                        .font(DZFont.inter(34, relativeTo: .largeTitle, weight: .medium))
                        .foregroundColor(DZColor.text)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityAddTraits(.isHeader)
                    stats
                }
                .frame(maxWidth: DZLayout.maxContentWidth, alignment: .leading)
                .padding(.horizontal, 28)
                .padding(.top, DZSpace.s8 + DZSpace.s6)
                .padding(.bottom, DZSpace.s6)
                .frame(maxWidth: .infinity)
            }
        }
        .safeAreaInset(edge: .bottom) {
            controls
        }
        .alert(L10n.string(message ?? "error.generic"), isPresented: $showMessage) {
            Button("common.ok", role: .cancel) { message = nil }
        }
    }

    private var stats: some View {
        TimelineView(.periodic(from: Date(), by: 1)) { _ in
            let now: Date = store.clock.now()
            let countdown: EscalationCountdown = EscalationCountdown.state(for: current, now: now)
            VStack(alignment: .leading, spacing: DZSpace.s6) {
                HStack(spacing: DZSpace.s4) {
                    DZStatCard(caption: L10n.string("incident.stat.duration"), value: IncidentFormat.shortDuration(seconds: now.timeIntervalSince(current.startedAt)))
                    DZStatCard(caption: L10n.string("incident.stat.escalation"), value: escalationValue(countdown))
                }
                if let hint: String = hintText(countdown) {
                    Text(hint)
                        .font(DZFont.bodySmall)
                        .foregroundColor(DZColor.neutral400)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
    }

    private func escalationValue(_ countdown: EscalationCountdown) -> String {
        switch countdown {
        case .counting(let seconds): return EscalationCountdown.clockText(seconds: seconds)
        case .due: return L10n.string("incident.countdown.dueShort")
        case .none: return L10n.string("incident.stat.noTimer")
        }
    }

    private func hintText(_ countdown: EscalationCountdown) -> String? {
        switch countdown {
        case .counting(let seconds): return L10n.format("incident.alert.hint", EscalationCountdown.clockText(seconds: seconds))
        case .due: return L10n.string("incident.countdown.due")
        case .none: return nil
        }
    }

    private var controls: some View {
        VStack(spacing: DZSpace.s4) {
            SlideToConfirmView(label: "incident.alert.slide", isBusy: isBusy, resetToken: resetToken) {
                Task { await take() }
            }
            HStack(spacing: DZSpace.s3) {
                Button {
                    Task { await escalate() }
                } label: {
                    Label("incident.action.escalate", systemImage: "arrow.up.to.line")
                }
                .buttonStyle(DZButtonStyle(kind: .secondary))
                .disabled(isBusy)
                Button {
                    Task { await snooze() }
                } label: {
                    Label(L10n.format("incident.alert.snooze", CriticalAlertView.snoozeMinutes), systemImage: "bell.slash")
                }
                .buttonStyle(DZButtonStyle(kind: .ghost))
                .disabled(isBusy)
            }
            Text("incident.alert.snoozeNote")
                .font(DZFont.caption)
                .foregroundColor(DZColor.neutral500)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: DZLayout.maxContentWidth)
        .padding(.horizontal, 28)
        .padding(.top, DZSpace.s4)
        .padding(.bottom, DZSpace.s4)
        .frame(maxWidth: .infinity)
    }

    // MARK: actions

    private func fail(_ key: String) {
        message = key
        showMessage = true
        resetToken += 1
    }

    private func take() async {
        guard !isBusy else { return }
        isBusy = true
        defer { isBusy = false }
        let result: IncidentsStore.ActionResult = await store.perform(.ack, incidentID: incident.id)
        // On success the store drops the alert (status is no longer "triggered"), which closes this screen.
        if case .failed(let key) = result { fail(key) }
    }

    private func escalate() async {
        guard !isBusy else { return }
        isBusy = true
        defer { isBusy = false }
        let result: IncidentsStore.ActionResult = await store.perform(.escalate, incidentID: incident.id)
        switch result {
        case .done, .queued: store.dismissAlert()
        case .failed(let key): fail(key)
        }
    }

    private func snooze() async {
        guard !isBusy else { return }
        isBusy = true
        defer { isBusy = false }
        let result: IncidentsStore.ActionResult = await store.snooze(incidentID: incident.id, minutes: CriticalAlertView.snoozeMinutes)
        switch result {
        case .done, .queued: store.dismissAlert()
        case .failed(let key): fail(key)
        }
    }
}
