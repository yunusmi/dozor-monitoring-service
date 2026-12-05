import SwiftUI

/// M5: the profile tab.
@MainActor
struct ProfileView: View {
    @EnvironmentObject private var session: SessionManager
    @ObservedObject var store: ProfileStore
    @State private var isSigningOut: Bool = false

    var body: some View {
        NavigationStack {
            ZStack {
                DZColor.bg.ignoresSafeArea()
                content
            }
            .toolbar(.hidden, for: .navigationBar)
        }
        .task {
            await store.load()
        }
    }

    private var content: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: DZSpace.s6) {
                header
                if case .failed(let key) = store.loadState {
                    Text(L10n.string(key))
                        .font(DZFont.caption)
                        .foregroundColor(DZColor.accent300)
                }
                notifications
                account
                serverRow
                Button {
                    isSigningOut = true
                    Task {
                        await session.signOut()
                        isSigningOut = false
                    }
                } label: {
                    Text("profile.signout")
                }
                .buttonStyle(DZButtonStyle(kind: .secondary))
                .disabled(isSigningOut)
            }
            .frame(maxWidth: DZLayout.maxContentWidth * 1.4, alignment: .leading)
            .padding(.horizontal, DZSpace.screen - 4)
            .padding(.top, DZSpace.s4)
            .padding(.bottom, DZSpace.s8)
            .frame(maxWidth: .infinity)
        }
        .refreshable {
            await store.load()
        }
    }

    private var displayName: String {
        let name: String = store.user.name ?? ""
        return name.isEmpty ? store.user.email : name
    }

    private var header: some View {
        HStack(spacing: DZSpace.s4) {
            Text(OrgMember.initials(of: displayName))
                .font(DZFont.section)
                .foregroundColor(DZColor.accent200)
                .frame(width: 52, height: 52)
                .background(Circle().fill(DZColor.accent800))
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: DZSpace.s1) {
                Text(displayName)
                    .font(DZFont.section)
                    .foregroundColor(DZColor.text)
                    .accessibilityAddTraits(.isHeader)
                Text(L10n.format("profile.signedInAs", store.user.email))
                    .font(DZFont.caption)
                    .foregroundColor(DZColor.neutral400)
            }
            Spacer(minLength: 0)
        }
    }

    // MARK: notifications

    private var notifications: some View {
        VStack(alignment: .leading, spacing: DZSpace.s3) {
            Text("profile.notifications")
                .font(DZFont.kicker)
                .foregroundColor(DZColor.neutral400)
            if !store.rulesLoaded {
                if case .loading = store.rulesLoadState {
                    ProgressView()
                } else {
                    Text(L10n.string(store.rulesLoadError ?? "profile.notifications.unavailable"))
                        .font(DZFont.bodySmall)
                        .foregroundColor(DZColor.neutral400)
                    Button {
                        Task { await store.load() }
                    } label: {
                        Text("incident.retry")
                    }
                    .buttonStyle(DZButtonStyle(kind: .secondary))
                }
            } else {
                switchRow("profile.notif.critical", "profile.notif.critical.sub", isOn: store.criticalOn) { (on: Bool) in await store.setCritical(on) }
                switchRow("profile.notif.warning", "profile.notif.warning.sub", isOn: store.warningOn) { (on: Bool) in await store.setWarning(on) }
                switchRow("profile.notif.shift", "profile.notif.shift.sub", isOn: store.onlyOnShiftOn) { (on: Bool) in await store.setOnlyOnShift(on) }
                switchRow("profile.notif.quiet", "profile.notif.quiet.sub", isOn: store.quietHoursOn) { (on: Bool) in await store.setQuietHours(on) }
                if let hint: String = store.rulesHint {
                    Text(LocalizedStringKey(hint))
                        .font(DZFont.caption)
                        .foregroundColor(DZColor.accent300)
                }
                if case .failed(let key) = store.rulesSave {
                    Text(L10n.string(key))
                        .font(DZFont.caption)
                        .foregroundColor(DZColor.accent300)
                }
            }
            // The phone's own permissions and the test alert (M7/M8, T-103): local, so shown even when the rules did not load.
            PushSettingsRow()
        }
    }

    private func switchRow(_ title: String, _ subtitle: String, isOn: Bool, change: @escaping (Bool) async -> Void) -> some View {
        let binding: Binding<Bool> = Binding<Bool>(
            get: { isOn },
            set: { (value: Bool) in Task { await change(value) } }
        )
        return Toggle(isOn: binding) {
            VStack(alignment: .leading, spacing: DZSpace.s1) {
                Text(LocalizedStringKey(title))
                    .font(DZFont.body)
                    .foregroundColor(DZColor.text)
                Text(LocalizedStringKey(subtitle))
                    .font(DZFont.caption)
                    .foregroundColor(DZColor.neutral400)
            }
        }
        .tint(DZColor.accent700)
        .disabled(store.rulesSave == .saving)
        .padding(.horizontal, 14)
        .padding(.vertical, DZSpace.s3)
        .frame(minHeight: DZLayout.minTap)
        .background(RoundedRectangle(cornerRadius: DZRadius.md).fill(DZColor.surface))
    }

    // MARK: account

    private var account: some View {
        VStack(alignment: .leading, spacing: DZSpace.s4) {
            Text("profile.account")
                .font(DZFont.kicker)
                .foregroundColor(DZColor.neutral400)
            DZTextField(label: "profile.name", text: $store.nameDraft, contentType: .name, submitLabel: .done)
            VStack(alignment: .leading, spacing: DZSpace.s2) {
                Text("profile.language")
                    .font(DZFont.bodySmall)
                    .foregroundColor(DZColor.neutral400)
                Picker("profile.language", selection: $store.localeDraft) {
                    Text("profile.language.ru").tag(AppLocale.ru)
                    Text("profile.language.en").tag(AppLocale.en)
                }
                .pickerStyle(.segmented)
            }
            NavigationLink {
                TimeZonePickerView(selection: $store.timezoneDraft)
            } label: {
                HStack {
                    VStack(alignment: .leading, spacing: DZSpace.s1) {
                        Text("profile.timezone")
                            .font(DZFont.bodySmall)
                            .foregroundColor(DZColor.neutral400)
                        Text(store.timezoneDraft + " (" + OnCallFormat.offsetLabel(zone: IncidentFormat.timeZone(named: store.timezoneDraft), at: Date()) + ")")
                            .font(DZFont.body)
                            .foregroundColor(DZColor.text)
                    }
                    Spacer(minLength: 0)
                    Image(systemName: "chevron.right")
                        .foregroundColor(DZColor.neutral500)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, DZSpace.s3)
                .frame(minHeight: DZLayout.minTap)
                .background(RoundedRectangle(cornerRadius: DZRadius.md).fill(DZColor.surface))
            }
            .buttonStyle(.plain)
            Button {
                Task { await store.saveProfile() }
            } label: {
                Text("profile.save")
            }
            .buttonStyle(DZButtonStyle(kind: .primary))
            .disabled(!store.hasPendingChange || store.profileSave == .saving)
            switch store.profileSave {
            case .saved:
                Text(LocalizedStringKey(store.localeDraft.rawValue == (Bundle.main.preferredLocalizations.first ?? "") ? "profile.saved" : "profile.saved.restart"))
                    .font(DZFont.caption)
                    .foregroundColor(DZColor.accent300)
            case .failed(let key):
                Text(L10n.string(key))
                    .font(DZFont.caption)
                    .foregroundColor(DZColor.accent300)
            case .idle, .saving:
                EmptyView()
            }
        }
    }

    private var serverRow: some View {
        HStack {
            Text("profile.server")
                .font(DZFont.bodySmall)
                .foregroundColor(DZColor.neutral400)
            Spacer()
            Text(session.target.baseURL.host ?? session.target.baseURL.absoluteString)
                .font(DZFont.mono)
                .foregroundColor(DZColor.neutral300)
        }
        .accessibilityElement(children: .combine)
    }
}

/// Searchable list of IANA time zones (Q-62: the zone is editable in the profile).
struct TimeZonePickerView: View {
    @Binding var selection: String
    @Environment(\.dismiss) private var dismiss: DismissAction
    @State private var query: String = ""

    var body: some View {
        List {
            ForEach(TimeZoneCatalog.filtered(query, in: TimeZoneCatalog.all), id: \.self) { (id: String) in
                Button {
                    selection = id
                    dismiss()
                } label: {
                    HStack {
                        Text(id)
                            .font(DZFont.body)
                            .foregroundColor(DZColor.text)
                        Spacer()
                        Text(OnCallFormat.offsetLabel(zone: IncidentFormat.timeZone(named: id), at: Date()))
                            .font(DZFont.caption)
                            .foregroundColor(DZColor.neutral400)
                        if id == selection {
                            Image(systemName: "checkmark").foregroundColor(DZColor.accent).accessibilityHidden(true)
                        }
                    }
                    .frame(minHeight: DZLayout.minTap)
                }
                .accessibilityAddTraits(id == selection ? [.isSelected] : [])
                .listRowBackground(DZColor.surface)
            }
        }
        .scrollContentBackground(.hidden)
        .background(DZColor.bg.ignoresSafeArea())
        .searchable(text: $query)
        .navigationTitle(Text("profile.timezone"))
        .navigationBarTitleDisplayMode(.inline)
    }
}
