import SwiftUI

/// M2: the incidents tab. Open / mine / all, pull to refresh, a banner while actions wait for the network.
@MainActor
struct IncidentsListView: View {
    @ObservedObject var store: IncidentsStore

    var body: some View {
        NavigationStack {
            ZStack {
                DZColor.bg.ignoresSafeArea()
                content
            }
            .toolbar(.hidden, for: .navigationBar)
            .navigationDestination(for: String.self) { (id: String) in
                IncidentDetailView(store: store, incidentID: id)
            }
        }
        .task {
            await store.refresh()
            store.startMonitoring()
        }
    }

    @ViewBuilder
    private var content: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: DZSpace.s6) {
                Text("tab.incidents")
                    .font(DZFont.inter(28, relativeTo: .largeTitle, weight: .medium))
                    .foregroundColor(DZColor.text)
                    .accessibilityAddTraits(.isHeader)
                filterPicker
                if !store.pending.isEmpty {
                    QueueBanner(count: store.pending.count)
                }
                if let notice: String = store.queueNotice {
                    // Inline, not an alert: it cannot collide with B2's alert or the B1 cover.
                    NoticeBanner(text: notice) { store.queueNotice = nil }
                }
                if store.isStale, let loaded: Date = store.lastLoadedAt {
                    Text(L10n.format("incident.stale", IncidentFormat.clockTime(loaded, timeZone: store.timeZone)))
                        .font(DZFont.caption)
                        .foregroundColor(DZColor.neutral400)
                }
                listBody
            }
            .frame(maxWidth: DZLayout.maxContentWidth * 1.4, alignment: .leading)
            .padding(.horizontal, DZSpace.screen - 4)
            .padding(.top, DZSpace.s4)
            .padding(.bottom, DZSpace.s8)
            .frame(maxWidth: .infinity)
        }
        .refreshable {
            await store.refresh()
        }
    }

    private var filterPicker: some View {
        Picker("incident.filter.title", selection: $store.filter) {
            Text(L10n.format("incident.filter.open", store.openCount)).tag(IncidentsStore.Filter.open)
            Text("incident.filter.mine").tag(IncidentsStore.Filter.mine)
            Text("incident.filter.all").tag(IncidentsStore.Filter.all)
        }
        .pickerStyle(.segmented)
    }

    @ViewBuilder
    private var listBody: some View {
        let rows: [Incident] = store.visibleIncidents
        switch store.loadState {
        case .loading where rows.isEmpty:
            HStack {
                Spacer()
                ProgressView()
                Spacer()
            }
            .padding(.top, DZSpace.s8)
        case .failed(let key) where rows.isEmpty:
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
            if rows.isEmpty {
                Text(L10n.string(store.filter == .open ? "incident.empty.open" : "incident.empty"))
                    .font(DZFont.body)
                    .foregroundColor(DZColor.neutral400)
                    .padding(.top, DZSpace.s4)
            } else {
                TimelineView(.periodic(from: Date(), by: 30)) { _ in
                    let now: Date = store.clock.now()
                    LazyVStack(spacing: DZSpace.s4) {
                        ForEach(rows) { (incident: Incident) in
                            NavigationLink(value: incident.id) {
                                IncidentRow(
                                    incident: incident,
                                    userID: store.userID,
                                    now: now,
                                    queued: store.hasQueuedActions(for: incident.id)
                                )
                            }
                            .buttonStyle(.plain)
                            .onAppear {
                                if incident.id == rows.last?.id {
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

struct IncidentRow: View {
    let incident: Incident
    let userID: String
    let now: Date
    let queued: Bool

    private var isHot: Bool {
        return incident.severity == .critical && incident.status == .triggered
    }

    private var dotColor: Color {
        if incident.status == .resolved { return DZColor.neutral600 }
        return incident.severity == .critical ? DZColor.accent : DZColor.accent600
    }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: DZRadius.md)
        VStack(alignment: .leading, spacing: DZSpace.s3) {
            HStack(spacing: DZSpace.s3) {
                Circle().fill(dotColor).frame(width: 7, height: 7)
                Text(IncidentText.meta(incident))
                    .font(DZFont.kicker)
                    .foregroundColor(DZColor.neutral400)
                Spacer(minLength: DZSpace.s3)
                Text(IncidentText.age(of: incident, now: now))
                    .font(DZFont.kicker)
                    .foregroundColor(DZColor.neutral400)
            }
            Text(incident.title)
                .font(DZFont.body)
                .foregroundColor(incident.isOpen ? DZColor.text : DZColor.neutral300)
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)
            Text(IncidentText.subtitle(incident, userID: userID, queued: queued))
                .font(DZFont.caption)
                .foregroundColor(queued || incident.status == .acknowledged ? DZColor.accent200 : DZColor.neutral400)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(14)
        .frame(minHeight: DZLayout.minTap)
        .background(shape.fill(incident.isOpen ? DZColor.surface : Color.clear))
        .overlay(shape.stroke(isHot ? DZColor.accent700 : Color.clear, lineWidth: 1))
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}

/// "N actions wait for the network".
struct QueueBanner: View {
    let count: Int

    var body: some View {
        HStack(spacing: DZSpace.s3) {
            Image(systemName: "arrow.triangle.2.circlepath")
                .foregroundColor(DZColor.accent300)
            Text(L10n.format("incident.queue.banner", count))
                .font(DZFont.bodySmall)
                .foregroundColor(DZColor.accent200)
            Spacer(minLength: 0)
        }
        .padding(DZSpace.s4)
        .background(RoundedRectangle(cornerRadius: DZRadius.md).fill(DZColor.accent900))
        .accessibilityElement(children: .combine)
    }
}

/// Message with a dismiss button (dropped queue actions).
struct NoticeBanner: View {
    let text: String
    let onDismiss: () -> Void

    var body: some View {
        HStack(alignment: .top, spacing: DZSpace.s3) {
            Image(systemName: "exclamationmark.circle")
                .foregroundColor(DZColor.accent300)
            Text(text)
                .font(DZFont.bodySmall)
                .foregroundColor(DZColor.text)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            Button(action: onDismiss) {
                Image(systemName: "xmark")
                    .foregroundColor(DZColor.neutral300)
                    .frame(width: DZLayout.minTap, height: DZLayout.minTap)
            }
            .accessibilityLabel(Text("incident.alert.close"))
        }
        .padding(.leading, DZSpace.s4)
        .padding(.vertical, DZSpace.s2)
        .background(RoundedRectangle(cornerRadius: DZRadius.md).fill(DZColor.accent900))
        .overlay(RoundedRectangle(cornerRadius: DZRadius.md).stroke(DZColor.accent700, lineWidth: 1))
    }
}
