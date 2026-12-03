import SwiftUI

/// Small outlined label ("Критично", "Вы ведёте").
struct DZTag: View {
    let text: String
    var filled: Bool = false

    var body: some View {
        Text(text)
            .font(DZFont.kicker)
            .foregroundColor(filled ? DZColor.accent100 : DZColor.accent300)
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(RoundedRectangle(cornerRadius: DZRadius.sm).fill(filled ? DZColor.accent700 : Color.clear))
            .overlay(RoundedRectangle(cornerRadius: DZRadius.sm).stroke(filled ? Color.clear : DZColor.accent700, lineWidth: 1))
    }
}

/// Card with a small caption and a value (B1/B2 "Длится 2 мин").
struct DZStatCard: View {
    let caption: String
    let value: String

    var body: some View {
        VStack(alignment: .leading, spacing: DZSpace.s1) {
            Text(caption)
                .font(DZFont.kicker)
                .foregroundColor(DZColor.neutral400)
            Text(value)
                .font(DZFont.inter(20, relativeTo: .title3))
                .foregroundColor(DZColor.text)
                .lineLimit(2)
                .minimumScaleFactor(0.7)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(DZSpace.s4)
        .background(RoundedRectangle(cornerRadius: DZRadius.md).fill(DZColor.surface))
        .accessibilityElement(children: .combine)
    }
}

/// Pulsing accent dot of the critical alert. Still when the user asked to reduce motion.
struct PulseDot: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion: Bool
    @State private var pulsing: Bool = false

    var body: some View {
        Circle()
            .fill(DZColor.accent)
            .frame(width: 8, height: 8)
            .opacity(pulsing ? 0.35 : 1)
            .onAppear {
                guard !reduceMotion else { return }
                withAnimation(.easeInOut(duration: 0.7).repeatForever(autoreverses: true)) {
                    pulsing = true
                }
            }
            .accessibilityHidden(true)
    }
}

/// The 64 px "Беру" slider. Drag the knob to the end to confirm; letting go earlier returns it.
/// VoiceOver and Switch Control get a plain activate action instead of the drag.
struct SlideToConfirmView: View {
    static let height: CGFloat = 64
    static let knob: CGFloat = 52
    static let inset: CGFloat = 6

    let label: LocalizedStringKey
    var isBusy: Bool = false
    /// Changing this value puts the knob back at the start (used after a failed action).
    var resetToken: Int = 0
    let onConfirm: () -> Void

    @State private var slide: SlideToConfirmState = SlideToConfirmState()

    var body: some View {
        GeometryReader { (geo: GeometryProxy) in
            let travel: CGFloat = max(0, geo.size.width - SlideToConfirmView.knob - SlideToConfirmView.inset * 2)
            ZStack(alignment: .leading) {
                Capsule()
                    .stroke(DZColor.accent, lineWidth: 1)
                    .shadow(color: DZColor.accent.opacity(0.3), radius: 14)
                Text(label)
                    .font(DZFont.inter(16, relativeTo: .body))
                    .foregroundColor(DZColor.accent100)
                    .lineLimit(1)
                    .minimumScaleFactor(0.7)
                    .frame(maxWidth: .infinity)
                    .padding(.leading, SlideToConfirmView.knob + SlideToConfirmView.inset)
                    .padding(.trailing, SlideToConfirmView.inset * 2)
                    .opacity(1 - Double(slide.progress))
                Circle()
                    .fill(DZColor.accent700)
                    .frame(width: SlideToConfirmView.knob, height: SlideToConfirmView.knob)
                    .overlay(
                        Group {
                            if isBusy {
                                ProgressView().tint(DZColor.accent100)
                            } else {
                                Image(systemName: "checkmark")
                                    .font(.system(size: 22, weight: .medium))
                                    .foregroundColor(DZColor.accent100)
                            }
                        }
                    )
                    .offset(x: SlideToConfirmView.inset + slide.offset)
                    .gesture(
                        DragGesture(minimumDistance: 0, coordinateSpace: .global)
                            .onChanged { (value: DragGesture.Value) in
                                guard !isBusy else { return }
                                slide.drag(translation: value.translation.width)
                            }
                            .onEnded { (_: DragGesture.Value) in
                                guard !isBusy else { return }
                                if slide.release() { onConfirm() }
                            }
                    )
            }
            .onAppear { slide.setTravel(travel) }
            .onChange(of: travel) { (_: CGFloat, newValue: CGFloat) in
                slide.setTravel(newValue)
            }
        }
        .frame(height: SlideToConfirmView.height)
        .onChange(of: resetToken) { (_: Int, _: Int) in
            withAnimation(.easeOut(duration: 0.2)) { slide.reset() }
        }
        .animation(.easeOut(duration: 0.15), value: slide.isConfirmed)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(label)
        .accessibilityAddTraits(.isButton)
        .accessibilityAction {
            if !isBusy { onConfirm() }
        }
    }
}

/// Text helpers shared by the incident screens.
enum IncidentText {
    static func severityLabel(_ severity: Severity) -> String {
        return severity == .critical ? L10n.string("incident.severity.critical") : L10n.string("incident.severity.warning")
    }

    /// "CRITICAL · INC-147" line of the list row.
    static func meta(_ incident: Incident) -> String {
        let word: String
        if incident.status == .resolved {
            word = L10n.string("incident.status.resolved")
        } else {
            word = severityLabel(incident.severity).uppercased()
        }
        return word + " · " + incident.displayNumber
    }

    static func age(of incident: Incident, now: Date) -> String {
        if incident.status == .resolved, let end: Date = incident.resolvedAt {
            return L10n.format("incident.ago", IncidentFormat.shortDuration(seconds: now.timeIntervalSince(end)))
        }
        return IncidentFormat.shortDuration(seconds: now.timeIntervalSince(incident.startedAt))
    }

    /// Second line of the list row.
    static func subtitle(_ incident: Incident, userID: String, queued: Bool) -> String {
        if queued { return L10n.string("incident.row.queued") }
        switch incident.status {
        case .triggered:
            return incident.escalated ? L10n.string("incident.row.escalated") : L10n.string("incident.row.unclaimed")
        case .acknowledged:
            return incident.ackedBy == userID ? L10n.string("incident.row.youOwn") : L10n.string("incident.row.acked")
        case .resolved:
            if let end: Date = incident.resolvedAt {
                return L10n.format("incident.row.resolvedIn", IncidentFormat.shortDuration(seconds: end.timeIntervalSince(incident.startedAt)))
            }
            return L10n.string("incident.status.resolved")
        }
    }

    static func eventTitle(_ event: IncidentEvent) -> String {
        if IncidentEvent.knownTypes.contains(event.type) { return L10n.string("incident.event." + event.type) }
        return L10n.string("incident.event.other")
    }

    /// "Escalates in 4:32" / "Escalation due"; nil when there is no timer.
    static func countdown(_ state: EscalationCountdown) -> String? {
        switch state {
        case .none: return nil
        case .counting(let seconds): return L10n.format("incident.countdown", EscalationCountdown.clockText(seconds: seconds))
        case .due: return L10n.string("incident.countdown.due")
        }
    }
}
