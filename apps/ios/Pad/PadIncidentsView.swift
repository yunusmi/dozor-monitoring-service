import SwiftUI

/// Strings that only the iPad layout needs (table Pad.strings, ru first); everything else reuses Localizable.strings.
enum PadText {
    static func string(_ key: String) -> String {
        return NSLocalizedString(key, tableName: "Pad", bundle: Bundle.main, value: key, comment: "")
    }
}

/// The incidents tab that follows the width: the phone list (M2) on a compact width, the iPad "пульт" (M12) on a regular one.
/// Slide Over and narrow Split View get the phone layout.
@MainActor
struct AdaptiveIncidentsView: View {
    @ObservedObject var store: IncidentsStore
    @Environment(\.horizontalSizeClass) private var sizeClass: UserInterfaceSizeClass?

    var body: some View {
        if sizeClass == .regular {
            PadIncidentsView(store: store)
        } else {
            IncidentsListView(store: store)
        }
    }
}

/// M12: incidents on the left (360 pt), the selected one on the right. Same store, queue and actions as the phone screens.
@MainActor
struct PadIncidentsView: View {
    @ObservedObject var store: IncidentsStore
    @State private var selection: String? = nil
    @State private var columns: NavigationSplitViewVisibility = .all

    /// Open ones first (newest first), then the rest in the store's order; the mockup shows recent resolved ones under the open.
    private var rows: [Incident] {
        let visible: [Incident] = store.visibleIncidents
        let open: [Incident] = visible.filter { (item: Incident) -> Bool in item.isOpen }
        let closed: [Incident] = visible.filter { (item: Incident) -> Bool in !item.isOpen }
        return open + closed
    }

    var body: some View {
        NavigationSplitView(columnVisibility: $columns) {
            sidebar
                .navigationSplitViewColumnWidth(min: 300, ideal: 360, max: 420)
                .toolbar(.hidden, for: .navigationBar)
        } detail: {
            ZStack {
                DZColor.bg.ignoresSafeArea()
                if let id: String = selection {
                    PadIncidentDetailView(store: store, incidentID: id)
                        .id(id)
                } else {
                    VStack(spacing: DZSpace.s3) {
                        Text(PadText.string("pad.empty.title"))
                            .font(DZFont.section)
                            .foregroundColor(DZColor.text)
                        Text(PadText.string("pad.empty.subtitle"))
                            .font(DZFont.body)
                            .foregroundColor(DZColor.neutral400)
                    }
                    .padding(DZSpace.screen)
                }
            }
        }
        .navigationSplitViewStyle(.balanced)
        .task {
            await store.refresh()
            store.startMonitoring()
            selectFirstIfNeeded()
        }
        .onChange(of: store.incidents) { (_: [Incident], _: [Incident]) in
            selectFirstIfNeeded()
        }
    }

    /// The most urgent open incident is selected when nothing is (the "пульт" opens on it).
    private func selectFirstIfNeeded() {
        if let current: String = selection, store.incidents.contains(where: { (item: Incident) -> Bool in item.id == current }) { return }
        let open: [Incident] = store.displayedIncidents.filter { (item: Incident) -> Bool in item.isOpen }
        let hot: Incident? = open.first(where: { (item: Incident) -> Bool in item.severity == .critical && item.status == .triggered })
        selection = (hot ?? open.first ?? store.displayedIncidents.first)?.id
    }

    private var sidebar: some View {
        ZStack {
            DZColor.surface.ignoresSafeArea()
            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                    Text("tab.incidents")
                        .font(DZFont.title)
                        .foregroundColor(DZColor.text)
                        .padding(.horizontal, 6)
                        .padding(.bottom, 6)
                        .accessibilityAddTraits(.isHeader)
                    Picker("incident.filter.title", selection: $store.filter) {
                        Text(L10n.format("incident.filter.open", store.openCount)).tag(IncidentsStore.Filter.open)
                        Text("incident.filter.mine").tag(IncidentsStore.Filter.mine)
                        Text("incident.filter.all").tag(IncidentsStore.Filter.all)
                    }
                    .pickerStyle(.segmented)
                    .padding(.bottom, 4)
                    if !store.pending.isEmpty {
                        QueueBanner(count: store.pending.count)
                    }
                    if let notice: String = store.queueNotice {
                        NoticeBanner(text: notice) { store.queueNotice = nil }
                    }
                    if store.isStale, let loaded: Date = store.lastLoadedAt {
                        Text(L10n.format("incident.stale", IncidentFormat.clockTime(loaded, timeZone: store.timeZone)))
                            .font(DZFont.caption)
                            .foregroundColor(DZColor.neutral400)
                    }
                    list
                }
                .padding(.horizontal, 18)
                .padding(.vertical, 28)
            }
            .refreshable {
                await store.refresh()
            }
        }
    }

    @ViewBuilder
    private var list: some View {
        let items: [Incident] = rows
        switch store.loadState {
        case .loading where items.isEmpty:
            ProgressView()
                .frame(maxWidth: .infinity)
                .padding(.top, DZSpace.s8)
        case .failed(let key) where items.isEmpty:
            VStack(alignment: .leading, spacing: DZSpace.s4) {
                Text(L10n.string(key))
                    .font(DZFont.body)
                    .foregroundColor(DZColor.neutral300)
                Button {
                    Task { await store.refresh() }
                } label: {
                    Text("incident.retry")
                }
                .buttonStyle(DZButtonStyle(kind: .secondary))
            }
        default:
            if items.isEmpty {
                Text(L10n.string(store.filter == .open ? "incident.empty.open" : "incident.empty"))
                    .font(DZFont.body)
                    .foregroundColor(DZColor.neutral400)
                    .padding(.horizontal, 6)
            } else {
                TimelineView(.periodic(from: Date(), by: 30)) { _ in
                    let now: Date = store.clock.now()
                    LazyVStack(spacing: 10) {
                        ForEach(items) { (incident: Incident) in
                            Button {
                                selection = incident.id
                            } label: {
                                PadIncidentRow(
                                    incident: incident,
                                    now: now,
                                    selected: selection == incident.id,
                                    queued: store.hasQueuedActions(for: incident.id)
                                )
                            }
                            .buttonStyle(.plain)
                            .onAppear {
                                if incident.id == items.last?.id {
                                    Task { await store.loadMore() }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

/// Sidebar row: "КРИТИЧНО · 14 мин" over the title; the selected row sits on the page colour with an accent ring.
struct PadIncidentRow: View {
    let incident: Incident
    let now: Date
    let selected: Bool
    let queued: Bool

    private var meta: String {
        if incident.status == .resolved {
            return L10n.string("incident.status.resolved") + " · " + IncidentText.age(of: incident, now: now)
        }
        return IncidentText.severityLabel(incident.severity).uppercased() + " · " + IncidentText.age(of: incident, now: now)
    }

    var body: some View {
        let shape: RoundedRectangle = RoundedRectangle(cornerRadius: DZRadius.md)
        VStack(alignment: .leading, spacing: 4) {
            Text(meta)
                .font(DZFont.inter(11, relativeTo: .caption2))
                .foregroundColor(DZColor.neutral400)
            Text(incident.title)
                .font(DZFont.inter(14, relativeTo: .subheadline))
                .foregroundColor(incident.isOpen ? DZColor.text : DZColor.neutral300)
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)
            if queued {
                Text("incident.tag.queued")
                    .font(DZFont.caption)
                    .foregroundColor(DZColor.accent300)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 12)
        .padding(.horizontal, 14)
        .frame(minHeight: DZLayout.minTap)
        .background(shape.fill(selected ? DZColor.bg : Color.clear))
        .overlay(shape.stroke(selected ? DZColor.accent700 : Color.clear, lineWidth: 1))
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(selected ? [.isButton, .isSelected] : [.isButton])
    }
}

/// Compact button of the iPad header (the phone buttons are full width).
struct PadButtonStyle: ButtonStyle {
    let primary: Bool

    func makeBody(configuration: Configuration) -> some View {
        PadButtonBody(primary: primary, configuration: configuration)
    }
}

private struct PadButtonBody: View {
    let primary: Bool
    let configuration: ButtonStyleConfiguration
    @Environment(\.isEnabled) private var isEnabled: Bool

    var body: some View {
        let shape: RoundedRectangle = RoundedRectangle(cornerRadius: DZRadius.md)
        configuration.label
            .font(DZFont.inter(14, relativeTo: .subheadline, weight: .medium))
            .foregroundColor(primary ? DZColor.accent : DZColor.text)
            .padding(.horizontal, 16)
            .frame(minHeight: DZLayout.minTap)
            .background(shape.fill(primary ? Color.clear : DZColor.surface))
            .overlay(shape.stroke(primary ? DZColor.accent : DZColor.neutral700, lineWidth: 1))
            .opacity(isEnabled ? (configuration.isPressed ? 0.7 : 1.0) : 0.45)
            .contentShape(Rectangle())
    }
}

/// The right side of M12: tags and actions, the title, then the timeline (left) and the facts and the note (right, 300 pt).
@MainActor
struct PadIncidentDetailView: View {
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
                    .buttonStyle(PadButtonStyle(primary: false))
                }
                .padding(DZSpace.screen)
            } else {
                ProgressView()
            }
        }
        .toolbar(.hidden, for: .navigationBar)
        .task { await vm.load() }
        .onChange(of: store.flushGeneration) { (_: Int, _: Int) in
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
            VStack(alignment: .leading, spacing: 24) {
                header(incident)
                Text(incident.title)
                    .font(DZFont.inter(30, relativeTo: .largeTitle, weight: .medium))
                    .foregroundColor(DZColor.text)
                    .fixedSize(horizontal: false, vertical: true)
                HStack(alignment: .top, spacing: 24) {
                    timeline
                        .frame(maxWidth: .infinity, alignment: .topLeading)
                    VStack(alignment: .leading, spacing: 12) {
                        facts(incident)
                        if incident.isOpen {
                            noteCard
                        }
                    }
                    .frame(width: 300)
                }
            }
            .padding(.horizontal, 32)
            .padding(.vertical, 28)
        }
        .refreshable { await vm.load() }
    }

    private func header(_ incident: Incident) -> some View {
        HStack(spacing: 10) {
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
            Spacer(minLength: DZSpace.s4)
            actions(incident)
        }
    }

    @ViewBuilder
    private func actions(_ incident: Incident) -> some View {
        if incident.isOpen {
            HStack(spacing: 8) {
                if incident.status == .triggered {
                    Button {
                        Task { await vm.run(.ack) }
                    } label: {
                        Label("incident.action.take", systemImage: "checkmark")
                    }
                    .buttonStyle(PadButtonStyle(primary: true))
                    .disabled(vm.isBusy || store.isQueued(.ack, incidentID: incident.id))
                }
                Button {
                    Task { await vm.run(.escalate) }
                } label: {
                    Label("incident.action.escalate", systemImage: "arrow.up.to.line")
                }
                .buttonStyle(PadButtonStyle(primary: false))
                .disabled(vm.isBusy || store.isQueued(.escalate, incidentID: incident.id))
                Button {
                    Task { await vm.run(.resolve) }
                } label: {
                    Label("incident.action.resolve", systemImage: "checkmark.circle")
                }
                .buttonStyle(PadButtonStyle(primary: incident.status != .triggered))
                .disabled(vm.isBusy || store.isQueued(.resolve, incidentID: incident.id))
            }
        }
    }

    private var alertCount: Int {
        var total: Int = 0
        for alert in vm.detail?.alerts ?? [] { total += alert.count }
        return total
    }

    /// Duration, alerts and the escalation timer (the mockup's error chart needs a series the incident contract does not have).
    private func facts(_ incident: Incident) -> some View {
        TimelineView(.periodic(from: Date(), by: 1)) { _ in
            let now: Date = store.clock.now()
            let end: Date = incident.resolvedAt ?? now
            VStack(alignment: .leading, spacing: 12) {
                DZStatCard(caption: L10n.string("incident.stat.duration"), value: IncidentFormat.shortDuration(seconds: end.timeIntervalSince(incident.startedAt)))
                DZStatCard(caption: L10n.string("incident.stat.alerts"), value: String(alertCount))
                DZStatCard(caption: L10n.string("incident.stat.escalation"), value: escalationValue(EscalationCountdown.state(for: incident, now: now)))
            }
        }
    }

    private func escalationValue(_ state: EscalationCountdown) -> String {
        switch state {
        case .none: return L10n.string("incident.stat.noTimer")
        case .counting(let seconds): return EscalationCountdown.clockText(seconds: seconds)
        case .due: return L10n.string("incident.countdown.dueShort")
        }
    }

    private var timeline: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(PadText.string("pad.timeline"))
                .font(DZFont.kicker)
                .foregroundColor(DZColor.neutral400)
            let events: [IncidentEvent] = vm.detail?.events ?? []
            if events.isEmpty && vm.queuedNotes.isEmpty {
                Text(PadText.string("pad.timeline.empty"))
                    .font(DZFont.bodySmall)
                    .foregroundColor(DZColor.neutral400)
            }
            ForEach(events) { (event: IncidentEvent) in
                TimelineRow(
                    time: IncidentFormat.clockTime(event.at, timeZone: store.timeZone),
                    title: IncidentText.eventTitle(event),
                    detail: event.noteText
                )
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

    private var noteCard: some View {
        VStack(alignment: .leading, spacing: DZSpace.s3) {
            Text(PadText.string("pad.note.title"))
                .font(DZFont.kicker)
                .foregroundColor(DZColor.neutral400)
            TextField("incident.note.placeholder", text: $vm.noteText, axis: .vertical)
                .lineLimit(2...6)
                .font(DZFont.bodySmall)
                .foregroundColor(DZColor.text)
                .padding(10)
                .background(RoundedRectangle(cornerRadius: DZRadius.md).fill(DZColor.bg))
            Button {
                Task { await vm.sendNote() }
            } label: {
                Label("incident.note.send", systemImage: "paperplane")
            }
            .buttonStyle(PadButtonStyle(primary: false))
            .disabled(vm.noteText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || vm.isBusy)
        }
        .padding(DZSpace.s4)
        .background(RoundedRectangle(cornerRadius: DZRadius.md).fill(DZColor.surface))
    }
}
