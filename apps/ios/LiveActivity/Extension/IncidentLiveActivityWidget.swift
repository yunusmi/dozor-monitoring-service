import ActivityKit
import SwiftUI
import WidgetKit

/// The extension's entry point: only the incident Live Activity (the home-screen widgets live in DozorWidgets).
@main
struct DozorLiveActivityBundle: WidgetBundle {
    var body: some Widget {
        IncidentLiveActivityWidget()
    }
}

/// M9: "DOZOR · Live Activity · INC-147 — Эскалация через 4:12" on the lock screen, and the Dynamic Island.
/// The countdown is drawn by the system (`Text(timerInterval:)`), so it runs without updates from the app.
struct IncidentLiveActivityWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: IncidentActivityAttributes.self) { (context: ActivityViewContext<IncidentActivityAttributes>) in
            IncidentLockScreenView(attributes: context.attributes, state: context.state, isStale: context.isStale)
                .activityBackgroundTint(LivePalette.surface.opacity(0.92))
                .activitySystemActionForegroundColor(LivePalette.accent)
                .widgetURL(context.attributes.url)
        } dynamicIsland: { (context: ActivityViewContext<IncidentActivityAttributes>) in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    HStack(spacing: 6) {
                        LiveMark()
                        Text(context.attributes.displayNumber)
                            .font(LiveFont.inter(13, relativeTo: .caption, weight: .medium))
                            .foregroundColor(LivePalette.neutral300)
                    }
                }
                DynamicIslandExpandedRegion(.trailing) {
                    LiveCountdownText(state: context.state, isStale: context.isStale, compact: true)
                        .font(LiveFont.inter(15, relativeTo: .body, weight: .medium))
                        .foregroundColor(LivePalette.accent200)
                        .multilineTextAlignment(.trailing)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(context.attributes.title)
                            .font(LiveFont.inter(15, relativeTo: .body, weight: .medium))
                            .foregroundColor(LivePalette.text)
                            .lineLimit(2)
                            // Hidden on a locked screen when the person turned on hiding of sensitive content.
                            .privacySensitive()
                        LiveStatusLine(state: context.state, isStale: context.isStale)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            } compactLeading: {
                LiveMark()
            } compactTrailing: {
                LiveCountdownText(state: context.state, isStale: context.isStale, compact: true)
                    .font(LiveFont.inter(13, relativeTo: .caption, weight: .medium))
                    .foregroundColor(LivePalette.accent200)
                    .frame(maxWidth: 52)
            } minimal: {
                LiveMark()
            }
            .widgetURL(context.attributes.url)
            .keylineTint(LivePalette.accent)
        }
    }
}

/// The lock-screen card (M9, bottom): kicker with the number, the title, the dot and the countdown line.
struct IncidentLockScreenView: View {
    let attributes: IncidentActivityAttributes
    let state: IncidentActivityAttributes.ContentState
    let isStale: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Text(LiveText.string(attributes.critical ? "live.kicker.critical" : "live.kicker"))
                    .font(LiveFont.inter(12, relativeTo: .caption))
                    .foregroundColor(LivePalette.neutral400)
                Spacer(minLength: 0)
                Text(attributes.displayNumber)
                    .font(LiveFont.inter(12, relativeTo: .caption))
                    .foregroundColor(LivePalette.neutral400)
            }
            Text(attributes.title)
                .font(LiveFont.inter(15, relativeTo: .body, weight: .medium))
                .foregroundColor(LivePalette.text)
                .lineLimit(2)
                .privacySensitive()
            LiveStatusLine(state: state, isStale: isStale)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }
}

/// "● Эскалация через 4:12" / "● Эскалация: зовём следующего" / "● Взято" / "● Ждёт ответа".
struct LiveStatusLine: View {
    let state: IncidentActivityAttributes.ContentState
    let isStale: Bool

    var body: some View {
        HStack(spacing: 10) {
            Circle()
                .fill(dotColor)
                .frame(width: 8, height: 8)
                .accessibilityHidden(true)
            LiveCountdownText(state: state, isStale: isStale, compact: false)
                .font(LiveFont.inter(13, relativeTo: .subheadline))
                .foregroundColor(LivePalette.text)
        }
    }

    private var dotColor: Color {
        switch IncidentActivityLogic.phase(state, now: Date()) {
        case .taken, .resolved: return LivePalette.neutral500
        case .counting, .escalating, .waiting: return LivePalette.accent
        }
    }
}

/// The countdown or the state, as one Text so it fits anywhere. `compact` drops the words around the timer.
struct LiveCountdownText: View {
    let state: IncidentActivityAttributes.ContentState
    let isStale: Bool
    let compact: Bool

    var body: some View {
        text
    }

    private var text: Text {
        let now: Date = Date()
        switch IncidentActivityLogic.phase(state, now: now) {
        case .counting(let until):
            // Stale = the system reached the stale date (the escalation moment) and the app has not updated the activity yet.
            if isStale { return Text(LiveText.string(compact ? "live.escalating.short" : "live.escalating")) }
            let timer: Text = Text(timerInterval: now...until, countsDown: true)
            if compact { return timer }
            return Text(LiveText.string("live.escalationIn")) + Text(" ") + timer
        case .escalating:
            return Text(LiveText.string(compact ? "live.escalating.short" : "live.escalating"))
        case .waiting:
            return Text(LiveText.string(compact ? "live.waiting.short" : "live.waiting"))
        case .taken:
            return Text(LiveText.string("live.taken"))
        case .resolved:
            return Text(LiveText.string("live.resolved"))
        }
    }
}

/// The brand mark: accent outline with the eye (M9 notification icon).
struct LiveMark: View {
    var body: some View {
        RoundedRectangle(cornerRadius: 6)
            .stroke(LivePalette.accent, lineWidth: 1)
            .frame(width: 20, height: 20)
            .overlay(
                Image(systemName: "eye.fill")
                    .font(.system(size: 10))
                    .foregroundColor(LivePalette.accent)
            )
            .accessibilityLabel(Text("Dozor"))
    }
}

#Preview("Lock screen", as: .content, using: IncidentActivityAttributes(incidentID: "00000000-0000-0000-0000-000000000147", number: 147, title: "gateway: push API не отвечает", critical: true)) {
    IncidentLiveActivityWidget()
} contentStates: {
    IncidentActivityAttributes.ContentState(status: "triggered", escalateAt: Date().addingTimeInterval(252).timeIntervalSince1970, escalationLevel: 0)
    IncidentActivityAttributes.ContentState(status: "acknowledged", escalateAt: nil, escalationLevel: 0)
}
