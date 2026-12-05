import SwiftUI

/// B2: one incident. Timeline, note field, and the actions: take it, escalate (also after it was taken, Q-40), resolve.
@MainActor
struct IncidentDetailView: View {
    @StateObject private var vm: IncidentDetailViewModel
    @ObservedObject private var store: IncidentsStore
    @State private var showMessage: Bool = false

    @MainActor
    init(store: IncidentsStore, incidentID: String) {
        _vm = StateObject(wrappedValue: IncidentDetailViewModel(store: store, incidentID: incidentID))
        _store = ObservedObject(wrappedValue: store)
    }

    var body: some View {
        ZStack {
            DZColor.bg.ignoresSafeArea()
            if let incident: Incident = vm.incident {
                loaded(incident)
            } else if case .failed(let key) = vm.loadState {
                VStack(alignment: .leading, spacing: DZSpace.s4) {
                    Text(L10n.string(key))
                        .font(DZFont.body)
                        .foregroundColor(DZColor.neutral300)
                    Button {
                        Task { await vm.load() }
                    } label: {
                        Text("incident.retry")
                    }
                    .buttonStyle(DZButtonStyle(kind: .secondary))
                }
                .padding(DZSpace.screen)
            } else {
                ProgressView()
            }
        }
        .navigationTitle(vm.incident?.displayNumber ?? "")
        .navigationBarTitleDisplayMode(.inline)
        .toolbarBackground(DZColor.bg, for: .navigationBar)
        .task { await vm.load() }
        .refreshable { await vm.load() }
        .onChange(of: store.flushGeneration) { (_: Int, _: Int) in
            // A queued note (or action) of this incident may just have gone out: reload the timeline.
            Task { await vm.load() }
        }
        .onChange(of: vm.message) { (_: String?, newValue: String?) in
            showMessage = newValue != nil
        }
        .alert(L10n.string(vm.message ?? "error.generic"), isPresented: $showMessage) {
            Button("common.ok", role: .cancel) { vm.message = nil }
        }
    }

    private func loaded(_ incident: Incident) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: DZSpace.s8) {
                header(incident)
                stats(incident)
                timeline(incident)
            }
            .frame(maxWidth: DZLayout.maxContentWidth * 1.4, alignment: .leading)
            .padding(.horizontal, DZSpace.screen - 4)
            .padding(.top, DZSpace.s4)
            .padding(.bottom, DZSpace.s6)
            .frame(maxWidth: .infinity)
        }
        .safeAreaInset(edge: .bottom) {
            actions(incident)
        }
    }

    private func header(_ incident: Incident) -> some View {
        VStack(alignment: .leading, spacing: DZSpace.s3) {
            HStack(spacing: DZSpace.s2) {
                DZTag(text: IncidentText.severityLabel(incident.severity))
                if incident.ackedBy == store.userID && incident.status == .acknowledged {
                    DZTag(text: L10n.string("incident.tag.youOwn"), filled: true)
                }
                if incident.escalated {
                    DZTag(text: L10n.string("incident.tag.escalated"))
                }
                if incident.manual {
                    DZTag(text: L10n.string("incident.tag.manual"))
                }
                if incident.status == .resolved {
                    DZTag(text: L10n.string("incident.status.resolved"))
                }
                if store.hasQueuedActions(for: incident.id) {
                    DZTag(text: L10n.string("incident.tag.queued"), filled: true)
                }
            }
            Text(incident.title)
                .font(DZFont.title)
                .foregroundColor(DZColor.text)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private var alertCount: Int {
        var total: Int = 0
        for alert in vm.detail?.alerts ?? [] { total += alert.count }
        return total
    }

    private func stats(_ incident: Incident) -> some View {
        TimelineView(.periodic(from: Date(), by: 1)) { _ in
            let now: Date = store.clock.now()
            let end: Date = incident.resolvedAt ?? now
            VStack(alignment: .leading, spacing: DZSpace.s4) {
                HStack(spacing: DZSpace.s4) {
                    DZStatCard(caption: L10n.string("incident.stat.duration"), value: IncidentFormat.shortDuration(seconds: end.timeIntervalSince(incident.startedAt)))
                    DZStatCard(caption: L10n.string("incident.stat.alerts"), value: String(alertCount))
                }
                if let line: String = IncidentText.countdown(EscalationCountdown.state(for: incident, now: now)) {
                    Text(line)
                        .font(DZFont.bodySmall)
                        .foregroundColor(DZColor.neutral300)
                }
            }
        }
    }

    private func timeline(_ incident: Incident) -> some View {
        VStack(alignment: .leading, spacing: DZSpace.s6) {
            if let events: [IncidentEvent] = vm.detail?.events {
                ForEach(events) { (event: IncidentEvent) in
                    TimelineRow(
                        time: IncidentFormat.clockTime(event.at, timeZone: store.timeZone),
                        title: IncidentText.eventTitle(event),
                        detail: event.noteText
                    )
                }
            }
            ForEach(vm.queuedNotes) { (note: QueuedAction) in
                TimelineRow(
                    time: IncidentFormat.clockTime(note.createdAt, timeZone: store.timeZone),
                    title: L10n.string("incident.event.note"),
                    detail: note.noteText,
                    queued: true
                )
            }
        }
    }

    private func actions(_ incident: Incident) -> some View {
        VStack(spacing: DZSpace.s4) {
            if incident.isOpen {
                HStack(spacing: DZSpace.s3) {
                    TextField("incident.note.placeholder", text: $vm.noteText)
                        .font(DZFont.body)
                        .foregroundColor(DZColor.text)
                        .submitLabel(.send)
                        .onSubmit { Task { await vm.sendNote() } }
                        .padding(.horizontal, 12)
                        .frame(minHeight: DZLayout.minTap)
                        .background(RoundedRectangle(cornerRadius: DZRadius.md).fill(DZColor.surface))
                    Button {
                        Task { await vm.sendNote() }
                    } label: {
                        Image(systemName: "paperplane.fill")
                            .frame(width: DZLayout.minTap, height: DZLayout.minTap)
                    }
                    .disabled(vm.noteText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || vm.isBusy)
                    .accessibilityLabel(Text("incident.note.send"))
                }
                if incident.status == .triggered {
                    Button {
                        Task { await vm.run(.ack) }
                    } label: {
                        Label("incident.action.take", systemImage: "checkmark")
                    }
                    .buttonStyle(DZButtonStyle(kind: .primary))
                    .disabled(vm.isBusy || store.isQueued(.ack, incidentID: incident.id))
                }
                HStack(spacing: DZSpace.s3) {
                    Button {
                        Task { await vm.run(.escalate) }
                    } label: {
                        Label("incident.action.escalate", systemImage: "arrow.up.to.line")
                    }
                    .buttonStyle(DZButtonStyle(kind: .secondary))
                    .disabled(vm.isBusy || store.isQueued(.escalate, incidentID: incident.id))
                    Button {
                        Task { await vm.run(.resolve) }
                    } label: {
                        Label("incident.action.resolve", systemImage: "checkmark.circle")
                    }
                    .buttonStyle(DZButtonStyle(kind: incident.status == .triggered ? .secondary : .primary))
                    .disabled(vm.isBusy || store.isQueued(.resolve, incidentID: incident.id))
                }
            }
        }
        .padding(.horizontal, DZSpace.screen - 4)
        .padding(.vertical, DZSpace.s4)
        .background(DZColor.bg)
    }
}

struct TimelineRow: View {
    let time: String
    let title: String
    var detail: String? = nil
    var queued: Bool = false

    var body: some View {
        HStack(alignment: .top, spacing: DZSpace.s4) {
            Text(time)
                .font(DZFont.caption.monospacedDigit())
                .foregroundColor(DZColor.neutral400)
                .frame(width: 44, alignment: .leading)
            VStack(alignment: .leading, spacing: DZSpace.s1) {
                Text(title)
                    .font(DZFont.bodySmall)
                    .foregroundColor(DZColor.text)
                if let detail: String = detail {
                    Text(detail)
                        .font(DZFont.caption)
                        .foregroundColor(DZColor.neutral400)
                }
                if queued {
                    Text("incident.tag.queued")
                        .font(DZFont.caption)
                        .foregroundColor(DZColor.accent300)
                }
            }
            Spacer(minLength: 0)
        }
        .accessibilityElement(children: .combine)
    }
}
