import SwiftUI

/// Round avatar with two letters.
struct DZAvatar: View {
    let initials: String
    var highlighted: Bool = false
    @ScaledMetric(relativeTo: .body) private var size: CGFloat = 32

    var body: some View {
        Text(initials)
            .font(DZFont.kicker)
            .foregroundColor(highlighted ? DZColor.accent100 : DZColor.neutral300)
            .frame(width: size, height: size)
            .background(Circle().fill(highlighted ? DZColor.accent700 : DZColor.neutral800))
            .accessibilityHidden(true)
    }
}

/// B3: the on-call tab.
@MainActor
struct OnCallView: View {
    @ObservedObject var store: OnCallStore
    @State private var showsSwap: Bool = false
    @ScaledMetric(relativeTo: .body) private var dayWidth: CGFloat = 56

    var body: some View {
        NavigationStack {
            ZStack {
                DZColor.bg.ignoresSafeArea()
                content
            }
            .toolbar(.hidden, for: .navigationBar)
        }
        .task {
            await store.refresh()
        }
        .sheet(isPresented: $showsSwap) {
            if let schedule: Schedule = store.schedule {
                SwapView(store: store, schedule: schedule, isPresented: $showsSwap)
            }
        }
    }

    private var content: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: DZSpace.s6) {
                Text("tab.oncall")
                    .font(DZFont.inter(28, relativeTo: .largeTitle, weight: .medium))
                    .foregroundColor(DZColor.text)
                    .accessibilityAddTraits(.isHeader)
                if store.schedules.count > 1 { schedulePicker }
                if store.isStale, let loaded: Date = store.lastLoadedAt {
                    Text(L10n.format("incident.stale", IncidentFormat.clockTime(loaded, timeZone: store.viewerZone)))
                        .font(DZFont.caption)
                        .foregroundColor(DZColor.neutral400)
                }
                stateBody(store.loadState)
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

    private var schedulePicker: some View {
        Picker("oncall.schedule", selection: Binding<String>(
            get: { store.selectedID ?? "" },
            set: { (id: String) in Task { await store.select(schedule: id) } }
        )) {
            ForEach(store.schedules) { (item: Schedule) in
                Text(item.name).tag(item.id)
            }
        }
        .pickerStyle(.menu)
    }

    @ViewBuilder
    private func stateBody(_ state: OnCallStore.LoadState) -> some View {
        switch state {
        case .idle, .loading:
            HStack {
                Spacer()
                ProgressView()
                Spacer()
            }
            .padding(.top, DZSpace.s8)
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
            if store.schedule == nil {
                // BUSINESS_LOGIC: no on-call at all means every alert goes to everyone.
                Text("oncall.empty")
                    .font(DZFont.body)
                    .foregroundColor(DZColor.neutral400)
            } else {
                TimelineView(.periodic(from: Date(), by: 60)) { _ in
                    VStack(alignment: .leading, spacing: DZSpace.s6) {
                        nowCard
                        myShiftCard
                        weekCard
                    }
                }
            }
        }
    }

    // MARK: now

    private var nowCard: some View {
        VStack(alignment: .leading, spacing: DZSpace.s3) {
            Text("oncall.now.title")
                .font(DZFont.kicker)
                .foregroundColor(DZColor.neutral400)
            if let now: OnCallNow = store.onCallNow {
                if let primary: OnCallSlot = now.primary {
                    personRow(primary, role: "oncall.role.primary")
                } else {
                    Text(LocalizedStringKey(now.backup == nil ? "oncall.nobody" : "oncall.noPrimary"))
                        .font(DZFont.body)
                        .foregroundColor(DZColor.text)
                    if let reason: String = now.nobodyReason {
                        Text(NSLocalizedString("oncall.nobody.reason." + reason, value: L10n.string("oncall.nobody.reason.no_layer"), comment: ""))
                            .font(DZFont.caption)
                            .foregroundColor(DZColor.neutral400)
                    }
                    if now.backup == nil {
                        Text("oncall.nobody.admins")
                            .font(DZFont.caption)
                            .foregroundColor(DZColor.accent300)
                    }
                }
                if let backup: OnCallSlot = now.backup {
                    personRow(backup, role: "oncall.role.backup")
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(DZSpace.s6)
        .background(RoundedRectangle(cornerRadius: DZRadius.lg).fill(DZColor.surface))
    }

    private func personRow(_ slot: OnCallSlot, role: String) -> some View {
        HStack(spacing: DZSpace.s4) {
            DZAvatar(initials: store.initials(for: slot.userID), highlighted: store.isMe(slot.userID))
            VStack(alignment: .leading, spacing: DZSpace.s1) {
                Text(store.name(for: slot.userID))
                    .font(DZFont.body)
                    .foregroundColor(DZColor.text)
                Text(L10n.string(role) + (slot.source == .overridden ? " \u{00B7} " + L10n.string("oncall.override") : ""))
                    .font(DZFont.caption)
                    .foregroundColor(DZColor.neutral400)
                timeLines(start: slot.startsAt, end: slot.endsAt)
            }
            Spacer(minLength: 0)
        }
        .accessibilityElement(children: .combine)
    }

    /// The range in the schedule zone and, when it reads differently there, in the viewer's zone.
    private func timeLines(start: Date, end: Date) -> some View {
        VStack(alignment: .leading, spacing: DZSpace.s1) {
            Text(OnCallFormat.range(start, end, zone: store.scheduleZone) + " (" + OnCallFormat.offsetSpan(zone: store.scheduleZone, start: start, end: end) + ")")
                .font(DZFont.caption)
                .foregroundColor(DZColor.neutral300)
            if let mine: String = OnCallFormat.viewerRange(start, end, scheduleZone: store.scheduleZone, viewerZone: store.viewerZone) {
                Text(L10n.format("oncall.yourTime", mine))
                    .font(DZFont.caption)
                    .foregroundColor(DZColor.neutral400)
            }
        }
    }

    // MARK: my shift

    @ViewBuilder
    private var myShiftCard: some View {
        VStack(alignment: .leading, spacing: DZSpace.s3) {
            Text(L10n.format("oncall.myShift", store.schedule?.name ?? ""))
                .font(DZFont.kicker)
                .foregroundColor(DZColor.neutral400)
            if let shift: OnCallSlot = store.myShift {
                timeLines(start: shift.startsAt, end: shift.endsAt)
                progressBar(for: shift)
                Text(shiftCaption(shift))
                    .font(DZFont.caption)
                    .foregroundColor(DZColor.neutral400)
                Button {
                    showsSwap = true
                } label: {
                    Text("oncall.swap")
                }
                .buttonStyle(DZButtonStyle(kind: .secondary))
                .disabled(store.swapForbidden)
                if store.swapForbidden {
                    Text("error.forbidden")
                        .font(DZFont.caption)
                        .foregroundColor(DZColor.accent300)
                }
            } else {
                Text("oncall.myShift.none")
                    .font(DZFont.body)
                    .foregroundColor(DZColor.neutral400)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(DZSpace.s6)
        .background(RoundedRectangle(cornerRadius: DZRadius.lg).fill(DZColor.surface))
        .overlay(RoundedRectangle(cornerRadius: DZRadius.lg).stroke(DZColor.accent700, lineWidth: 1))
    }

    private func shiftCaption(_ shift: OnCallSlot) -> String {
        let now: Date = store.clock.now()
        if shift.startsAt <= now { return L10n.format("oncall.endsIn", IncidentFormat.shortDuration(seconds: shift.endsAt.timeIntervalSince(now))) }
        return L10n.format("oncall.startsIn", IncidentFormat.shortDuration(seconds: shift.startsAt.timeIntervalSince(now)))
    }

    private func progressBar(for shift: OnCallSlot) -> some View {
        let now: Date = store.clock.now()
        let total: TimeInterval = max(1, shift.endsAt.timeIntervalSince(shift.startsAt))
        let share: Double = min(1, max(0, now.timeIntervalSince(shift.startsAt) / total))
        return GeometryReader { (proxy: GeometryProxy) in
            ZStack(alignment: .leading) {
                Capsule().fill(DZColor.neutral800)
                Capsule().fill(DZColor.accent).frame(width: proxy.size.width * CGFloat(share))
            }
        }
        .frame(height: 4)
        .accessibilityHidden(true)
    }

    // MARK: week

    private var weekCard: some View {
        VStack(alignment: .leading, spacing: DZSpace.s3) {
            Text("oncall.week")
                .font(DZFont.kicker)
                .foregroundColor(DZColor.neutral400)
            ForEach(store.week, id: \.dayStart) { (day: DayRotation) in
                dayRow(day)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func dayRow(_ day: DayRotation) -> some View {
        HStack(alignment: .top, spacing: DZSpace.s4) {
            Text(OnCallFormat.dayCaption(day.dayStart, zone: store.scheduleZone))
                .font(DZFont.bodySmall)
                .foregroundColor(DZColor.neutral400)
                .frame(width: dayWidth, alignment: .leading)
            VStack(alignment: .leading, spacing: DZSpace.s3) {
                if day.slots.isEmpty {
                    Text("oncall.nobody.short")
                        .font(DZFont.bodySmall)
                        .foregroundColor(DZColor.neutral500)
                } else {
                    ForEach(day.slots, id: \.startsAt) { (slot: OnCallSlot) in
                        HStack(spacing: DZSpace.s3) {
                            DZAvatar(initials: store.initials(for: slot.userID), highlighted: store.isMe(slot.userID))
                            Text(store.name(for: slot.userID))
                                .font(DZFont.body)
                                .foregroundColor(DZColor.text)
                            Spacer(minLength: DZSpace.s3)
                            Text(dayNote(slot, day: day))
                                .font(DZFont.caption)
                                .foregroundColor(DZColor.neutral400)
                        }
                    }
                }
            }
        }
        .padding(.vertical, DZSpace.s2)
        .accessibilityElement(children: .combine)
    }

    /// A slot that fills the whole day has no note; a partial one names the time it covers, in the schedule zone.
    private func dayNote(_ slot: OnCallSlot, day: DayRotation) -> String {
        let zone: TimeZone = store.scheduleZone
        if slot.startsAt <= day.dayStart && slot.endsAt >= day.dayEnd { return "" }
        let from: String = slot.startsAt <= day.dayStart ? "00:00" : IncidentFormat.clockTime(slot.startsAt, timeZone: zone)
        let to: String = slot.endsAt >= day.dayEnd ? "24:00" : IncidentFormat.clockTime(slot.endsAt, timeZone: zone)
        return from + "\u{2013}" + to
    }
}

/// M6: swap a slice of the shift.
@MainActor
struct SwapView: View {
    @StateObject private var model: SwapViewModel
    private let candidates: [OrgMember]
    private let store: OnCallStore
    @Binding var isPresented: Bool

    @MainActor
    init(store: OnCallStore, schedule: Schedule, isPresented: Binding<Bool>) {
        let shift: OnCallSlot? = store.myShift
        let now: Date = store.clock.now()
        let start: Date = max(now, shift?.startsAt ?? now)
        let end: Date = shift?.endsAt ?? start.addingTimeInterval(86_400)
        _model = StateObject(wrappedValue: SwapViewModel(scheduleID: schedule.id, scheduleZone: schedule.zone, start: start, end: end, source: store.source, ownSlots: store.mySlots, clock: store.clock, onForbidden: { [weak store] in store?.markSwapForbidden() }))
        self.candidates = store.swapCandidates
        self.store = store
        _isPresented = isPresented
    }

    private var pickerCalendar: Calendar {
        var calendar: Calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = model.scheduleZone
        return calendar
    }

    var body: some View {
        ZStack {
            DZColor.bg.ignoresSafeArea()
            ScrollView {
                VStack(alignment: .leading, spacing: DZSpace.s6) {
                    Text("swap.title")
                        .font(DZFont.title)
                        .foregroundColor(DZColor.text)
                        .accessibilityAddTraits(.isHeader)
                    slotSection
                    peopleSection
                    if model.showsValidation, let key: String = model.validation.messageKey {
                        Text(L10n.string(key))
                            .font(DZFont.caption)
                            .foregroundColor(DZColor.accent300)
                    }
                    if case .failed(let key) = model.sendState {
                        Text(L10n.string(key))
                            .font(DZFont.caption)
                            .foregroundColor(DZColor.accent300)
                    }
                    if model.sendState == .sent {
                        Text("swap.sent")
                            .font(DZFont.body)
                            .foregroundColor(DZColor.accent300)
                    }
                    actionButton
                }
                .frame(maxWidth: DZLayout.maxContentWidth, alignment: .leading)
                .padding(DZSpace.screen)
                .frame(maxWidth: .infinity)
            }
        }
        .presentationDetents([.large])
    }

    private var slotSection: some View {
        VStack(alignment: .leading, spacing: DZSpace.s3) {
            Text("swap.slot")
                .font(DZFont.kicker)
                .foregroundColor(DZColor.neutral400)
            // Pickers show the schedule zone: a handover on a DST day keeps its local time.
            DatePicker("swap.from", selection: $model.start, displayedComponents: [.date, .hourAndMinute])
                .environment(\.timeZone, model.scheduleZone)
                .environment(\.calendar, pickerCalendar)
            DatePicker("swap.to", selection: $model.end, displayedComponents: [.date, .hourAndMinute])
                .environment(\.timeZone, model.scheduleZone)
                .environment(\.calendar, pickerCalendar)
            Text(L10n.format("swap.zone", model.scheduleZone.identifier, OnCallFormat.offsetSpan(zone: model.scheduleZone, start: model.start, end: model.end)))
                .font(DZFont.caption)
                .foregroundColor(DZColor.neutral400)
            if let mine: String = OnCallFormat.viewerRange(model.start, model.end, scheduleZone: model.scheduleZone, viewerZone: store.viewerZone) {
                Text(L10n.format("oncall.yourTime", mine))
                    .font(DZFont.caption)
                    .foregroundColor(DZColor.neutral400)
            }
        }
    }

    private var peopleSection: some View {
        VStack(alignment: .leading, spacing: DZSpace.s3) {
            Text("swap.to.whom")
                .font(DZFont.kicker)
                .foregroundColor(DZColor.neutral400)
            if candidates.isEmpty {
                Text("swap.nobody")
                    .font(DZFont.body)
                    .foregroundColor(DZColor.neutral400)
            }
            ForEach(candidates) { (member: OrgMember) in
                let chosen: Bool = model.chosenID == member.userID
                Button {
                    model.chosenID = member.userID
                } label: {
                    HStack(spacing: DZSpace.s4) {
                        DZAvatar(initials: member.initials, highlighted: chosen)
                        Text(store.name(for: member.userID))
                            .font(DZFont.body)
                            .foregroundColor(DZColor.text)
                        Spacer(minLength: 0)
                        Image(systemName: chosen ? "checkmark.circle.fill" : "circle")
                            .foregroundColor(chosen ? DZColor.accent : DZColor.neutral500)
                            .accessibilityHidden(true)
                    }
                    .padding(12)
                    .frame(maxWidth: .infinity, minHeight: DZLayout.minTap, alignment: .leading)
                    .background(RoundedRectangle(cornerRadius: DZRadius.md).fill(DZColor.surface))
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(chosen ? [.isSelected] : [])
            }
        }
    }

    private var actionButton: some View {
        Button {
            if model.sendState == .sent {
                isPresented = false
            } else {
                Task { await model.send() }
            }
        } label: {
            Text(LocalizedStringKey(model.sendState == .sent ? "swap.done" : "swap.send"))
        }
        .buttonStyle(DZButtonStyle(kind: .primary))
        .disabled(model.sendState == .sending || store.swapForbidden)
    }
}
