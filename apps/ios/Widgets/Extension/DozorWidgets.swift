import SwiftUI
import WidgetKit

/// One timeline entry: the stored snapshot drawn at `date` (only the relative texts change between entries).
struct DozorEntry: TimelineEntry {
    let date: Date
    let snapshot: WidgetSnapshot
}

/// Reads the App Group snapshot. Entries every 10 minutes for 3 hours; the app asks for a reload whenever it writes new data.
struct DozorProvider: TimelineProvider {
    static let step: TimeInterval = 10 * 60
    static let entries: Int = 19

    func placeholder(in context: Context) -> DozorEntry {
        let now: Date = Date()
        return DozorEntry(date: now, snapshot: WidgetSamples.snapshot(now: now))
    }

    func getSnapshot(in context: Context, completion: @escaping (DozorEntry) -> Void) {
        let now: Date = Date()
        if context.isPreview {
            completion(DozorEntry(date: now, snapshot: WidgetSamples.snapshot(now: now)))
            return
        }
        completion(DozorEntry(date: now, snapshot: WidgetSnapshotStore.shared.read()))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<DozorEntry>) -> Void) {
        let snapshot: WidgetSnapshot = WidgetSnapshotStore.shared.read()
        let dates: [Date] = WidgetLogic.entryDates(from: Date(), step: DozorProvider.step, count: DozorProvider.entries)
        let entries: [DozorEntry] = dates.map { (date: Date) -> DozorEntry in DozorEntry(date: date, snapshot: snapshot) }
        completion(Timeline(entries: entries, policy: .atEnd))
    }
}

@main
struct DozorWidgetBundle: WidgetBundle {
    var body: some Widget {
        DozorStatusWidget()
        DozorOnCallWidget()
        DozorIncidentsWidget()
    }
}

struct DozorStatusWidget: Widget {
    let kind: String = "dev.dozor.widget.status"

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: DozorProvider()) { (entry: DozorEntry) in
            StatusWidgetView(entry: entry)
        }
        .configurationDisplayName(Text("widget.status.name"))
        .description(Text("widget.status.description"))
        .supportedFamilies([.systemMedium])
    }
}

struct DozorOnCallWidget: Widget {
    let kind: String = "dev.dozor.widget.oncall"

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: DozorProvider()) { (entry: DozorEntry) in
            OnCallWidgetView(entry: entry)
        }
        .configurationDisplayName(Text("widget.oncall.name"))
        .description(Text("widget.oncall.description"))
        .supportedFamilies([.systemSmall])
    }
}

struct DozorIncidentsWidget: Widget {
    let kind: String = "dev.dozor.widget.incidents"

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: DozorProvider()) { (entry: DozorEntry) in
            IncidentsWidgetView(entry: entry)
        }
        .configurationDisplayName(Text("widget.incidents.name"))
        .description(Text("widget.incidents.description"))
        .supportedFamilies([.systemSmall])
    }
}

/// Gallery and placeholder data (the M10 mockup). Never shown as real data.
enum WidgetSamples {
    static func snapshot(now: Date) -> WidgetSnapshot {
        let services: WidgetServicesData = WidgetServicesData(
            projectName: "CompanyApp",
            envName: "production",
            ok: 15,
            total: 16,
            rows: [
                WidgetServiceRow(name: "gateway", health: .down, detail: "503"),
                WidgetServiceRow(name: "auth", health: .degraded, detail: WidgetText.string("widget.sample.ssl")),
                WidgetServiceRow(name: "postgresql", health: .ok, detail: WidgetText.string("widget.sample.latency")),
            ],
            updatedAt: now
        )
        let top: WidgetTopIncident = WidgetTopIncident(
            number: 147,
            title: WidgetText.string("widget.sample.title"),
            critical: true,
            untaken: true,
            startedAt: now.addingTimeInterval(-14 * 60)
        )
        let incidents: WidgetIncidentsData = WidgetIncidentsData(openCount: 1, untakenCount: 1, top: top, updatedAt: now)
        let onCall: WidgetOnCallData = WidgetOnCallData(
            onCallNow: false,
            at: now.addingTimeInterval(2 * 86_400),
            timeZone: TimeZone.current.identifier,
            updatedAt: now
        )
        return WidgetSnapshot(owner: "sample", services: services, incidents: incidents, onCall: onCall)
    }
}

#Preview(as: .systemMedium) {
    DozorStatusWidget()
} timeline: {
    DozorEntry(date: Date(), snapshot: WidgetSamples.snapshot(now: Date()))
    DozorEntry(date: Date(), snapshot: WidgetSnapshot.empty)
}

#Preview(as: .systemSmall) {
    DozorIncidentsWidget()
} timeline: {
    DozorEntry(date: Date(), snapshot: WidgetSamples.snapshot(now: Date()))
}

#Preview(as: .systemSmall) {
    DozorOnCallWidget()
} timeline: {
    DozorEntry(date: Date(), snapshot: WidgetSamples.snapshot(now: Date()))
}
