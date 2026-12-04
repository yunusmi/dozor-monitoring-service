import SwiftUI

/// Texts of the service screens.
enum ServiceText {
    static func typeName(_ type: String) -> String {
        return NSLocalizedString("service.type." + type, value: type, comment: "")
    }

    static func stateName(_ state: ServiceState?) -> String {
        guard let state: ServiceState = state else { return L10n.string("service.state.no_data") }
        return L10n.string("service.state." + state.rawValue)
    }

    /// "http · Backend"
    static func subtitle(_ service: Service) -> String {
        var parts: [String] = [typeName(service.type)]
        if let team: String = service.ownerTeam, !team.isEmpty { parts.append(team) }
        return parts.joined(separator: " \u{00B7} ")
    }

    static func summary(healthy: Int, total: Int) -> String {
        return L10n.format("service.summary", healthy, total)
    }
}

/// Dot of a service state: accent with a glow for a problem, grey when healthy.
struct ServiceStateDot: View {
    let state: ServiceState?

    private var isProblem: Bool {
        return state == .critical || state == .warning
    }

    private var color: Color {
        switch state {
        case .critical: return DZColor.accent
        case .warning: return DZColor.accent600
        case .maintenance: return DZColor.accent800
        case .ok, .none, .noData: return DZColor.neutral500
        }
    }

    var body: some View {
        Circle()
            .fill(color)
            .frame(width: 8, height: 8)
            .shadow(color: isProblem ? color : Color.clear, radius: isProblem ? 4 : 0)
            .accessibilityHidden(true)
    }
}

/// M3: the services tab.
@MainActor
struct ServicesListView: View {
    @ObservedObject var store: ServicesStore

    var body: some View {
        NavigationStack {
            ZStack {
                DZColor.bg.ignoresSafeArea()
                content
            }
            .toolbar(.hidden, for: .navigationBar)
            .navigationDestination(for: String.self) { (id: String) in
                if let row: ServiceRow = store.rows.first(where: { (item: ServiceRow) -> Bool in item.id == id }) {
                    ServiceDetailView(row: row, envID: store.selectedEnvID, source: store.source, timeZone: store.timeZone)
                }
            }
        }
        .task {
            await store.refresh()
        }
    }

    private var content: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: DZSpace.s6) {
                Text("tab.services")
                    .font(DZFont.inter(28, relativeTo: .largeTitle, weight: .medium))
                    .foregroundColor(DZColor.text)
                    .accessibilityAddTraits(.isHeader)
                if !store.environments.isEmpty { envPills }
                if store.isTruncated {
                    Text(L10n.format("service.truncated", store.services.count))
                        .font(DZFont.caption)
                        .foregroundColor(DZColor.accent300)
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

    private var envPills: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: DZSpace.s3) {
                ForEach(store.environments) { (env: DozorEnvironment) in
                    let selected: Bool = env.id == store.selectedEnvID
                    Button {
                        Task { await store.select(environment: env.id) }
                    } label: {
                        Text(env.name)
                            .font(DZFont.bodySmall)
                            .foregroundColor(selected ? DZColor.accent100 : DZColor.neutral300)
                            .padding(.horizontal, 12)
                            .frame(minHeight: DZLayout.minTap)
                            .background(Capsule().fill(selected ? DZColor.accent700 : Color.clear))
                            .overlay(Capsule().stroke(selected ? Color.clear : DZColor.neutral700, lineWidth: 1))
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(selected ? [.isSelected] : [])
                }
            }
        }
    }

    @ViewBuilder
    private var listBody: some View {
        switch store.loadState {
        case .idle, .loading:
            if store.services.isEmpty {
                HStack {
                    Spacer()
                    ProgressView()
                    Spacer()
                }
                .padding(.top, DZSpace.s8)
            } else {
                rowsView
            }
        case .failed(let key):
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
        case .loaded:
            if store.services.isEmpty {
                Text("service.empty")
                    .font(DZFont.body)
                    .foregroundColor(DZColor.neutral400)
            } else {
                rowsView
            }
        }
    }

    private var rowsView: some View {
        VStack(alignment: .leading, spacing: DZSpace.s4) {
            HStack {
                Text("service.now")
                    .font(DZFont.kicker)
                    .foregroundColor(DZColor.neutral400)
                Spacer()
                let counts: (healthy: Int, total: Int) = store.summary
                Text(ServiceText.summary(healthy: counts.healthy, total: counts.total))
                    .font(DZFont.caption)
                    .foregroundColor(DZColor.neutral300)
            }
            LazyVStack(spacing: DZSpace.s3) {
                ForEach(store.rows) { (row: ServiceRow) in
                    NavigationLink(value: row.id) {
                        ServiceRowView(row: row)
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }
}

struct ServiceRowView: View {
    let row: ServiceRow

    private var isProblem: Bool {
        return row.state == .critical || row.state == .warning
    }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: DZRadius.md)
        HStack(spacing: DZSpace.s4) {
            ServiceStateDot(state: row.state)
            VStack(alignment: .leading, spacing: DZSpace.s1) {
                Text(row.service.name)
                    .font(DZFont.body)
                    .foregroundColor(DZColor.text)
                Text(ServiceText.subtitle(row.service))
                    .font(DZFont.caption)
                    .foregroundColor(DZColor.neutral400)
            }
            Spacer(minLength: DZSpace.s3)
            Text(ServiceText.stateName(row.state))
                .font(DZFont.bodySmall)
                .foregroundColor(isProblem ? DZColor.accent200 : DZColor.neutral300)
        }
        .padding(14)
        .frame(maxWidth: .infinity, minHeight: DZLayout.minTap, alignment: .leading)
        .background(shape.fill(DZColor.surface))
        .overlay(shape.stroke(isProblem ? DZColor.accent700 : Color.clear, lineWidth: 1))
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}

/// M4: one service, its checks and the quick action.
@MainActor
struct ServiceDetailView: View {
    @StateObject private var store: ServiceDetailStore
    @State private var confirmsSilence: Bool = false
    private let timeZone: TimeZone

    @MainActor
    init(row: ServiceRow, envID: String?, source: DozorSource, timeZone: TimeZone = TimeZone.current) {
        self.timeZone = timeZone
        _store = StateObject(wrappedValue: ServiceDetailStore(service: row.service, state: row.state, envID: envID, source: source))
    }

    var body: some View {
        ZStack {
            DZColor.bg.ignoresSafeArea()
            ScrollView {
                VStack(alignment: .leading, spacing: DZSpace.s6) {
                    header
                    checksSection
                    actions
                }
                .frame(maxWidth: DZLayout.maxContentWidth * 1.4, alignment: .leading)
                .padding(.horizontal, DZSpace.screen - 4)
                .padding(.vertical, DZSpace.s4)
                .frame(maxWidth: .infinity)
            }
            .refreshable {
                await store.load()
            }
        }
        .navigationTitle(store.service.name)
        .navigationBarTitleDisplayMode(.inline)
        .task {
            await store.load()
        }
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: DZSpace.s2) {
            HStack(spacing: DZSpace.s3) {
                ServiceStateDot(state: store.state)
                Text(store.service.name)
                    .font(DZFont.title)
                    .foregroundColor(DZColor.text)
                    .accessibilityAddTraits(.isHeader)
            }
            Text(ServiceText.stateName(store.state) + " \u{00B7} " + ServiceText.subtitle(store.service))
                .font(DZFont.bodySmall)
                .foregroundColor(DZColor.neutral400)
        }
    }

    @ViewBuilder
    private var checksSection: some View {
        VStack(alignment: .leading, spacing: DZSpace.s3) {
            Text("service.checks")
                .font(DZFont.kicker)
                .foregroundColor(DZColor.neutral400)
            switch store.loadState {
            case .idle, .loading:
                ProgressView()
            case .failed(let key):
                Text(L10n.string(key))
                    .font(DZFont.body)
                    .foregroundColor(DZColor.neutral300)
            case .loaded:
                if store.checks.isEmpty {
                    Text("service.checks.empty")
                        .font(DZFont.body)
                        .foregroundColor(DZColor.neutral400)
                } else {
                    ForEach(store.checks) { (check: CheckSummary) in
                        CheckRow(check: check)
                    }
                }
            }
        }
    }

    private var actions: some View {
        VStack(alignment: .leading, spacing: DZSpace.s3) {
            Button {
                confirmsSilence = true
            } label: {
                Text("service.silence")
            }
            .buttonStyle(DZButtonStyle(kind: .secondary))
            .disabled(store.silenceState == .running || store.silencedUntil != nil || store.silenceState == .failed("error.forbidden"))
            .confirmationDialog(Text(L10n.format("service.silence.confirm.title", store.service.name)), isPresented: $confirmsSilence, titleVisibility: .visible) {
                Button("service.silence.confirm.action") {
                    Task { await store.silence() }
                }
                Button("service.silence.confirm.cancel", role: .cancel) {}
            } message: {
                Text(L10n.format("service.silence.confirm.message", IncidentFormat.clockTime(store.proposedEnd(), timeZone: timeZone)))
            }
            if let until: Date = store.silencedUntil {
                Text(L10n.format("service.silence.done", IncidentFormat.clockTime(until, timeZone: timeZone)))
                    .font(DZFont.caption)
                    .foregroundColor(DZColor.accent300)
            }
            if case .failed(let key) = store.silenceState {
                Text(L10n.string(key))
                    .font(DZFont.caption)
                    .foregroundColor(DZColor.accent300)
            }
        }
    }
}

struct CheckRow: View {
    let check: CheckSummary

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: DZRadius.md)
        HStack(spacing: DZSpace.s3) {
            Text(check.target ?? check.kind)
                .font(DZFont.mono)
                .foregroundColor(DZColor.neutral300)
                .lineLimit(2)
            Spacer(minLength: DZSpace.s3)
            if check.intervalSeconds > 0 {
                Text(L10n.format("service.interval", check.intervalSeconds))
                    .font(DZFont.caption)
                    .foregroundColor(DZColor.neutral400)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, minHeight: DZLayout.minTap, alignment: .leading)
        .background(shape.fill(DZColor.surface))
        .accessibilityElement(children: .combine)
    }
}
