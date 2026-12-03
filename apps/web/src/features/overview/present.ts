import type { OverviewIncident, OverviewService, ServiceState } from './source';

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

export function incidentPath(i: OverviewIncident): string {
  return `/incidents/INC-${String(i.number)}`;
}
