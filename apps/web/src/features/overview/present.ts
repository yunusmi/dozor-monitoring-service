import type { DayState, OverviewIncident, OverviewService, ServiceState } from './source';

export type DotStatus = 'healthy' | 'degraded' | 'problem' | 'unknown';

/** Healthy is quiet grey; only a failing or degraded service gets the accent (README: accent only for problems). */
export function dotOf(state: ServiceState): DotStatus {
  switch (state) {
    case 'ok': return 'healthy';
    case 'warning': return 'degraded';
    case 'critical': return 'problem';
    case 'no_data':
    case 'maintenance': return 'unknown';
  }
}

export const STATE_LABEL = { ok: 'stateOk', warning: 'stateWarning', critical: 'stateCritical', no_data: 'stateNoData', maintenance: 'stateMaintenance' } as const;

const RANK: Readonly<Record<ServiceState, number>> = { critical: 0, warning: 1, no_data: 2, maintenance: 3, ok: 4 };

/** Problems first (as the mockup), the server's order inside a group (the sort is stable). */
export function sortServices(rows: readonly OverviewService[]): OverviewService[] {
  return rows.map((row, i) => ({ row, i })).sort((a, b) => RANK[a.row.state] - RANK[b.row.state] || a.i - b.i).map((x) => x.row);
}

/** The incident the banner is about: not yet acknowledged first, then the oldest; the rest are counted. */
export function primaryIncident(rows: readonly OverviewIncident[]): OverviewIncident | null {
  const sorted = [...rows].sort((a, b) => Number(a.status === 'acknowledged') - Number(b.status === 'acknowledged') || Date.parse(a.startedAt) - Date.parse(b.startedAt));
  return sorted[0] ?? null;
}

/** Percent that never rounds a missed minute up to "100": 99.996 shows as 99.99. */
export function floorPct(value: number): number {
  return value >= 100 ? 100 : Math.floor(value * 100) / 100;
}

export function countDays(days: readonly string[], state: string): number {
  return days.filter((d) => d === state).length;
}

const DAY_RANK: Readonly<Record<DayState, number>> = { none: 0, up: 1, degraded: 2, down: 3 };

/**
 * The strip of A1 draws 45 bars for 90 days (the mockup; the API leaves the grouping to the client): two days to a bar, counted from
 * today backwards so today is in the last bar, an odd day left over is the first bar alone. A bar is the worse of its days, so a down
 * day is never hidden by a good neighbour.
 */
export function pairDays(days: readonly DayState[]): DayState[] {
  const bars: DayState[] = [];
  for (let end = days.length; end > 0; end -= 2) {
    const a = days[end - 1] ?? 'none';
    const b = end >= 2 ? (days[end - 2] ?? 'none') : 'none';
    bars.push(DAY_RANK[a] >= DAY_RANK[b] ? a : b);
  }
  return bars.reverse();
}

/** Where a service is checked from, as the parts of the quiet second line of A1 ("агент acme-dc-1", "3 региона"); empty: nothing known. */
export type WherePart = { readonly kind: 'agent'; readonly name: string } | { readonly kind: 'agents'; readonly count: number } | { readonly kind: 'regions'; readonly count: number };

export function whereParts(s: Pick<OverviewService, 'agents' | 'regions'>): WherePart[] {
  const parts: WherePart[] = [];
  const only = s.agents.length === 1 ? s.agents[0] : undefined;
  // one agent the member may see by name is named; otherwise (several, or names hidden by Q-57) they are counted
  if (only !== undefined && only.name !== null) parts.push({ kind: 'agent', name: only.name });
  else if (s.agents.length > 0) parts.push({ kind: 'agents', count: s.agents.length });
  if (s.regions.length > 0) parts.push({ kind: 'regions', count: s.regions.length });
  return parts;
}

const KIND_LABEL = {
  http: 'kindHttp', ssl: 'kindSsl', dns: 'kindDns', tcp: 'kindTcp', postgres: 'kindPostgres', redis: 'kindRedis',
  rabbitmq: 'kindRabbitmq', kafka: 'kindKafka', k8s: 'kindK8s', node: 'kindNode', heartbeat: 'kindHeartbeat',
} as const;
export type KindLabelKey = (typeof KIND_LABEL)[keyof typeof KIND_LABEL];
const KIND_LABELS: ReadonlyMap<string, KindLabelKey> = new Map(Object.entries(KIND_LABEL));

/** The tag text of a check kind; a kind of a newer server is shown as it came (null here). */
export function kindLabel(kind: string): KindLabelKey | null {
  return KIND_LABELS.get(kind) ?? null;
}

/**
 * The page of an incident is `/incidents/$incidentId`, and it reads GET /incidents/{id}, whose `id` is the uuid (contract
 * `incidentsGet`, IdParams). INC-N is only how the incident is named on screen: a link by it opened "no such incident" (T-375 D13).
 */
export function incidentPath(i: Pick<OverviewIncident, 'id'>): string {
  return `/incidents/${encodeURIComponent(i.id)}`;
}
