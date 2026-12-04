import SwiftUI

@main
struct DozorWatchApp: App {
    @StateObject private var store: WatchStore

    /// The session is activated at launch (Apple's advice), not when a view appears: a context sent while the app was
    /// in the background is read as soon as the app starts.
    init() {
        let created: WatchStore = WatchStore()
        created.activate()
        _store = StateObject(wrappedValue: created)
    }

    var body: some Scene {
        WindowGroup {
            WatchRootView(store: store)
        }
    }
}

/// Nocturne colours for the watch (always dark). Values are the dark ones of Core/Design/Tokens.swift.
enum WatchColor {
    static func hex(_ value: UInt32) -> Color {
        return Color(red: Double((value >> 16) & 0xFF) / 255, green: Double((value >> 8) & 0xFF) / 255, blue: Double(value & 0xFF) / 255)
    }

    static let bg: Color = hex(0x161826)
    static let text: Color = hex(0xE9E9ED)
    static let accent: Color = hex(0x9184D9)
    static let accent100: Color = hex(0xF5F4FF)
    static let accent200: Color = hex(0xE7E5FE)
    static let accent300: Color = hex(0xD2CEFD)
    static let neutral400: Color = hex(0xB2B6CA)
    static let neutral700: Color = hex(0x595D6C)
}

/// Strings of the watch app (its own Localizable.strings, ru first).
enum WatchText {
    static func string(_ key: String) -> String {
        return NSLocalizedString(key, comment: "")
    }

    static func format(_ key: String, _ args: CVarArg...) -> String {
        return String(format: NSLocalizedString(key, comment: ""), locale: Locale.current, arguments: args)
    }

    /// "14 мин", "9 ч", "3 дн", "<1 мин".
    static func age(seconds: TimeInterval) -> String {
        let total: Int = max(0, Int(seconds))
        if total < 60 { return string("watch.time.lessThanMinute") }
        if total < 3600 { return format("watch.time.minutes", total / 60) }
        if total < 86_400 { return format("watch.time.hours", total / 3600) }
        return format("watch.time.days", total / 86_400)
    }
}

/// M11: one card per open incident, paged vertically with the crown. Empty and signed-out states say what to do on the phone.
struct WatchRootView: View {
    @ObservedObject var store: WatchStore

    var body: some View {
        NavigationStack {
            Group {
                switch store.screen {
                case .notSynced:
                    WatchMessageView(title: WatchText.string("watch.notSynced.title"), text: WatchText.string("watch.notSynced.text"))
                case .signedOut:
                    WatchMessageView(title: WatchText.string("watch.signedOut.title"), text: WatchText.string("watch.signedOut.text"))
                case .calm:
                    WatchMessageView(title: WatchText.string("watch.calm.title"), text: WatchText.string("watch.calm.text"))
                case .cards(let cards):
                    TabView {
                        ForEach(cards) { (card: WatchCard) in
                            WatchIncidentCard(card: card, isSending: store.sending.contains(card.id), store: store)
                        }
                    }
                    .tabViewStyle(.verticalPage)
                }
            }
            .background(WatchColor.bg.ignoresSafeArea())
        }
        .alert(item: $store.notice) { (notice: WatchStore.Notice) in
            Alert(title: Text(WatchText.string("watch.notice." + notice.rawValue)), dismissButton: .default(Text(WatchText.string("watch.ok"))))
        }
    }
}

struct WatchMessageView: View {
    let title: String
    let text: String

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title)
                .font(.system(size: 17, weight: .medium))
                .foregroundColor(WatchColor.text)
            Text(text)
                .font(.system(size: 12))
                .foregroundColor(WatchColor.neutral400)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .padding(.horizontal, 4)
        .accessibilityElement(children: .combine)
    }
}

/// One incident. `alert`: kicker "КРИТИЧНО", the title, "Беру". `owned`: "INC-147", "Вы ведёте", "Открыть на iPhone".
struct WatchIncidentCard: View {
    let card: WatchCard
    let isSending: Bool
    @ObservedObject var store: WatchStore

    private var incident: WatchIncident { return card.incident }

    private var kicker: String {
        switch card.mode {
        case .alert:
            return WatchText.string(incident.critical ? "watch.kicker.critical" : "watch.kicker.warning")
        case .owned, .taken:
            return incident.displayNumber
        }
    }

    private var kickerColor: Color {
        return card.mode == .alert ? WatchColor.accent200 : WatchColor.neutral400
    }

    private var title: String {
        return card.mode == .owned ? WatchText.string("watch.owned.title") : incident.title
    }

    private func subtitle(now: Date) -> String {
        let age: String = WatchText.age(seconds: now.timeIntervalSince(incident.startedAt))
        var parts: [String] = []
        switch card.mode {
        case .alert:
            parts.append(incident.displayNumber)
            parts.append(age)
            if incident.escalated { parts.append(WatchText.string("watch.escalated")) }
        case .owned:
            parts.append(WatchText.string("watch.owned.escalationStopped"))
            parts.append(incident.title)
        case .taken:
            parts.append(WatchText.string("watch.taken"))
            parts.append(age)
        }
        if incident.queued { parts.append(WatchText.string("watch.queued")) }
        return parts.joined(separator: " · ")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(kicker)
                .font(.system(size: 11, weight: .medium))
                .foregroundColor(kickerColor)
            Text(title)
                .font(.system(size: 17, weight: .medium))
                .foregroundColor(WatchColor.text)
                .lineLimit(3)
                .minimumScaleFactor(0.8)
            TimelineView(.everyMinute) { timeline in
                Text(subtitle(now: timeline.date))
                    .font(.system(size: 12))
                    .foregroundColor(WatchColor.neutral400)
                    .lineLimit(3)
            }
            Spacer(minLength: 4)
            action
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .padding(.horizontal, 4)
        .userActivity("dev.dozor.incident", isActive: card.mode != .alert) { (activity: NSUserActivity) in
            // Handoff: the phone shows Dozor in its app switcher and opens this incident.
            activity.title = incident.displayNumber
            activity.userInfo = ["incident_id": incident.id]
            activity.isEligibleForHandoff = true
        }
    }

    @ViewBuilder
    private var action: some View {
        if card.mode == .alert {
            Button {
                store.take(incident)
            } label: {
                ZStack {
                    if isSending {
                        ProgressView()
                    } else {
                        Text(WatchText.string("watch.take"))
                    }
                }
                .frame(maxWidth: .infinity, minHeight: 40)
            }
            .buttonStyle(WatchOutlineButtonStyle(stroke: WatchColor.accent, foreground: WatchColor.accent100))
            .disabled(isSending)
        } else {
            Button {
                store.showOpenOnPhone()
            } label: {
                Text(WatchText.string("watch.openOnPhone"))
                    .lineLimit(1)
                    .minimumScaleFactor(0.7)
                    .frame(maxWidth: .infinity, minHeight: 40)
            }
            .buttonStyle(WatchOutlineButtonStyle(stroke: WatchColor.neutral700, foreground: WatchColor.text))
        }
    }
}

/// 40 pt capsule with a 1 pt outline (M11 buttons).
struct WatchOutlineButtonStyle: ButtonStyle {
    let stroke: Color
    let foreground: Color

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 14))
            .foregroundColor(foreground)
            .background(Capsule().fill(Color.clear))
            .overlay(Capsule().stroke(stroke, lineWidth: 1))
            .opacity(configuration.isPressed ? 0.6 : 1)
            .contentShape(Capsule())
    }
}
