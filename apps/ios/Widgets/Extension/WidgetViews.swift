import SwiftUI
import WidgetKit

// M10: three home-screen widgets. Each draws what the app stored after its last successful load; none of them calls the API.
// A tap opens the app (`dozor://…` links; the app may route them to a tab).

/// Shown when there is nothing to draw: signed out, or no data yet.
private struct WidgetMessageView: View {
    let label: String?
    let text: String
    let palette: WidgetPalette

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Image(systemName: "eye.fill")
                    .foregroundColor(palette.accent)
                if let label: String = label {
                    Text(label)
                        .foregroundColor(palette.neutral400)
                }
            }
            .font(WidgetFont.inter(11, relativeTo: .caption2))
            Spacer(minLength: 0)
            Text(text)
                .font(WidgetFont.inter(13, relativeTo: .footnote, weight: .medium))
                .foregroundColor(palette.text)
                .lineLimit(3)
                .minimumScaleFactor(0.8)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .accessibilityElement(children: .combine)
    }
}

private func emptyText(_ snapshot: WidgetSnapshot) -> String {
    return WidgetText.string(snapshot.isSignedIn ? "widget.openApp" : "widget.signIn")
}

// MARK: status (systemMedium)

struct StatusWidgetView: View {
    let entry: DozorEntry
    @Environment(\.colorScheme) private var scheme: ColorScheme

    var body: some View {
        let palette: WidgetPalette = WidgetPalette.of(scheme)
        content(palette)
            .containerBackground(for: .widget) {
                palette.surface
            }
            .widgetURL(URL(string: "dozor://services"))
    }

    @ViewBuilder
    private func content(_ palette: WidgetPalette) -> some View {
        if entry.snapshot.isSignedIn, let data: WidgetServicesData = entry.snapshot.services {
            loaded(data, palette)
        } else {
            WidgetMessageView(label: WidgetText.string("widget.status.label"), text: emptyText(entry.snapshot), palette: palette)
        }
    }

    private func header(_ data: WidgetServicesData) -> String {
        if let project: String = data.projectName, !project.isEmpty {
            return project + " · " + data.envName
        }
        return data.envName
    }

    private func summary(_ data: WidgetServicesData) -> String {
        if data.total == 0 { return WidgetText.string("widget.status.noServices") }
        return WidgetText.format("widget.status.summary", data.ok, data.total)
    }

    private func dotColor(_ health: WidgetHealth, _ palette: WidgetPalette) -> Color {
        switch health {
        case .down: return palette.accent
        case .degraded: return palette.accent600
        case .ok: return palette.neutral500
        }
    }

    private func serviceRow(_ row: WidgetServiceRow, _ palette: WidgetPalette) -> some View {
        HStack(spacing: 10) {
            Circle()
                .fill(dotColor(row.health, palette))
                .frame(width: 7, height: 7)
            Text(row.name)
                .foregroundColor(palette.text)
                .lineLimit(1)
            Spacer(minLength: 4)
            if let detail: String = row.detail {
                Text(detail)
                    .foregroundColor(row.health == .down ? palette.accent200 : palette.neutral300)
                    .lineLimit(1)
            }
        }
        .font(WidgetFont.inter(13, relativeTo: .footnote))
        // Hidden on a locked phone (StandBy, lock-screen previews): service names say what the company runs.
        .privacySensitive()
    }

    private func loaded(_ data: WidgetServicesData, _ palette: WidgetPalette) -> some View {
        let rows: [WidgetServiceRow] = WidgetLogic.worstRows(data.rows)
        let stale: Bool = WidgetLogic.isStale(updatedAt: data.updatedAt, now: entry.date)
        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Image(systemName: "eye.fill")
                    .foregroundColor(palette.accent)
                Text(header(data))
                    .lineLimit(1)
                    .privacySensitive()
                Spacer(minLength: 4)
                if stale {
                    Text(WidgetText.format("widget.updatedAgo", WidgetText.age(WidgetLogic.age(seconds: entry.date.timeIntervalSince(data.updatedAt)))))
                        .lineLimit(1)
                        .foregroundColor(palette.neutral500)
                }
            }
            .font(WidgetFont.inter(12, relativeTo: .caption))
            .foregroundColor(palette.neutral400)
            Text(summary(data))
                .font(WidgetFont.inter(20, relativeTo: .title3, weight: .medium))
                .foregroundColor(palette.text)
                .lineLimit(1)
                .minimumScaleFactor(0.8)
            ForEach(rows.indices, id: \.self) { (index: Int) in
                serviceRow(rows[index], palette)
            }
            Spacer(minLength: 0)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .accessibilityElement(children: .combine)
    }
}

// MARK: on call (systemSmall)

struct OnCallWidgetView: View {
    let entry: DozorEntry
    @Environment(\.colorScheme) private var scheme: ColorScheme

    var body: some View {
        let palette: WidgetPalette = WidgetPalette.of(scheme)
        content(palette)
            .containerBackground(for: .widget) {
                palette.surface
            }
            .widgetURL(URL(string: "dozor://oncall"))
    }

    @ViewBuilder
    private func content(_ palette: WidgetPalette) -> some View {
        if entry.snapshot.isSignedIn {
            tile(palette)
        } else {
            WidgetMessageView(label: WidgetText.string("widget.oncall.label"), text: emptyText(entry.snapshot), palette: palette)
        }
    }

    /// Main line and the small line at the bottom.
    private func lines() -> (value: String, detail: String) {
        let data: WidgetOnCallData? = entry.snapshot.onCall
        let zone: String = data?.timeZone ?? TimeZone.current.identifier
        switch WidgetLogic.onCallState(data, now: entry.date) {
        case .now(let until):
            return (WidgetText.string("widget.oncall.now"), WidgetText.format("widget.oncall.until", WidgetText.shiftTime(until, zoneID: zone, now: entry.date)))
        case .next(let at):
            return (WidgetText.nextShift(WidgetLogic.ahead(seconds: at.timeIntervalSince(entry.date))), WidgetText.shiftTime(at, zoneID: zone, now: entry.date))
        case .noShift:
            return (WidgetText.string("widget.oncall.none"), "")
        case .stale:
            return (WidgetText.string("widget.openApp"), "")
        }
    }

    private func tile(_ palette: WidgetPalette) -> some View {
        let text: (value: String, detail: String) = lines()
        return VStack(alignment: .leading, spacing: 6) {
            Text(WidgetText.string("widget.oncall.label"))
                .font(WidgetFont.inter(11, relativeTo: .caption2))
                .foregroundColor(palette.neutral400)
            Text(text.value)
                .font(WidgetFont.inter(15, relativeTo: .subheadline, weight: .medium))
                .foregroundColor(palette.text)
                .lineLimit(3)
                .minimumScaleFactor(0.8)
            Spacer(minLength: 0)
            if !text.detail.isEmpty {
                Text(text.detail)
                    .font(WidgetFont.inter(11, relativeTo: .caption2))
                    .foregroundColor(palette.neutral400)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .accessibilityElement(children: .combine)
    }
}

// MARK: open incidents (systemSmall)

struct IncidentsWidgetView: View {
    let entry: DozorEntry
    @Environment(\.colorScheme) private var scheme: ColorScheme

    /// The accent ring of the mockup: something open that nobody has taken.
    private var needsAttention: Bool {
        guard entry.snapshot.isSignedIn, let data: WidgetIncidentsData = entry.snapshot.incidents else { return false }
        return data.untakenCount > 0
    }

    var body: some View {
        let palette: WidgetPalette = WidgetPalette.of(scheme)
        content(palette)
            .containerBackground(for: .widget) {
                ZStack {
                    palette.surface
                    if needsAttention {
                        // Half of a 2 pt stroke is clipped by the widget edge: a 1 pt ring remains.
                        ContainerRelativeShape()
                            .stroke(palette.accent700, lineWidth: 2)
                    }
                }
            }
            .widgetURL(URL(string: "dozor://incidents"))
    }

    @ViewBuilder
    private func content(_ palette: WidgetPalette) -> some View {
        if entry.snapshot.isSignedIn, let data: WidgetIncidentsData = entry.snapshot.incidents {
            tile(data, palette)
        } else {
            WidgetMessageView(label: WidgetText.string("widget.incidents.name"), text: emptyText(entry.snapshot), palette: palette)
        }
    }

    private func label(_ data: WidgetIncidentsData) -> String {
        if data.openCount == 0 { return WidgetText.string("widget.incidents.noneOpen") }
        return WidgetText.format("widget.incidents.open", data.openCount)
    }

    private func footer(_ data: WidgetIncidentsData) -> String {
        guard let top: WidgetTopIncident = data.top else { return WidgetText.string("widget.incidents.calm") }
        let age: String = WidgetText.age(WidgetLogic.age(seconds: entry.date.timeIntervalSince(top.startedAt)))
        return "INC-" + String(top.number) + " · " + age
    }

    private func tile(_ data: WidgetIncidentsData, _ palette: WidgetPalette) -> some View {
        let stale: Bool = WidgetLogic.isStale(updatedAt: data.updatedAt, now: entry.date)
        return VStack(alignment: .leading, spacing: 6) {
            Text(label(data))
                .font(WidgetFont.inter(11, relativeTo: .caption2))
                .foregroundColor(data.untakenCount > 0 ? palette.accent200 : palette.neutral400)
                .lineLimit(1)
            Text(String(data.openCount))
                .font(WidgetFont.inter(32, relativeTo: .largeTitle, weight: .medium))
                .foregroundColor(palette.text)
                .lineLimit(1)
                .minimumScaleFactor(0.6)
            Spacer(minLength: 0)
            Text(footer(data))
                .font(WidgetFont.inter(11, relativeTo: .caption2))
                .foregroundColor(palette.neutral400)
                .lineLimit(1)
                .privacySensitive()
            if stale {
                Text(WidgetText.format("widget.updatedAgo", WidgetText.age(WidgetLogic.age(seconds: entry.date.timeIntervalSince(data.updatedAt)))))
                    .font(WidgetFont.inter(10, relativeTo: .caption2))
                    .foregroundColor(palette.neutral500)
                    .lineLimit(1)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .accessibilityElement(children: .combine)
    }
}
