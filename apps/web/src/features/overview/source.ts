import { SERVICE_STATES, toClient, type INCIDENT_STATUSES, type ServiceState } from '@dozor/contracts/common';
import { MAX_OVERVIEW_AGENTS, MAX_OVERVIEW_INCIDENTS, MAX_OVERVIEW_REGIONS, MAX_OVERVIEW_SERVICES, OVERVIEW_DAYS, Overview } from '@dozor/contracts/services';
import type { useApi } from '../../app/public';

/**
 * A1 / W1 / W2 (overview) on `GET /overview` (contract `overviewGet` of @dozor/contracts/services, T-342). The answer kept the field
 * names of its first version (`uptime`, `open_incidents`, `kpis.uptime`) and added the blocks A1 needed (check kinds, regions, agents,
 * 90 day states, ack info and cause of an incident, KPIs checks_total, mtta, ssl_expiring, slo_target). Rules of this client:
 *  - The answer is read with the open client schema of the contract (a newer enum value stays a string, extra fields are ignored). An
 *    answer that does not match it, or an incident time that is not a time, is an error: the screen shows it with a retry rather than
 *    a half-read overview that could hide a failing service.
 *  - An unknown service state is "no data", an unknown day state is `none`; an incident of an unknown status is still open (shown),
 *    a resolved one is not. Numbers out of their range are "no data" (percent) or 0 (counts); lists are capped like the contract.
 *  - Live updates: there is no WebSocket gateway yet, so the HTTP source POLLS (`pollMs`, default 30 s, paused in a hidden tab).
 *    The screen only knows `subscribe()`: a WebSocket source replaces the poller by calling `onChange` on events.
 */
export type { ServiceState };
export type DayState = 'up' | 'degraded' | 'down' | 'none';

export interface OverviewAgent {
  readonly id: string;
  /** null: the member may not see agent names (Q-57). */
  readonly name: string | null;
}

export interface OverviewService {
  readonly id: string;
  readonly name: string;
  readonly state: ServiceState;
  /** Check kinds of the contract (`http`, `postgres`, ...); a kind of a newer server stays as it came. */
  readonly checkKinds: readonly string[];
  /** Cloud locations the checks run from, sorted. */
  readonly regions: readonly string[];
  readonly agents: readonly OverviewAgent[];
  /** The last 90 UTC days, oldest first; the last one is today. */
  readonly days: readonly DayState[];
  readonly p95Ms: number | null;
  /** Percent over 30 days, 0..100; null = no data. */
  readonly uptimePct: number | null;
}

export interface OverviewCause {
  readonly incidentId: string;
  readonly serviceId: string;
  readonly name: string;
}

export interface OverviewIncident {
  readonly id: string;
  readonly number: number;
  readonly title: string;
  readonly serviceId: string | null;
  readonly startedAt: string;
  /** Any status but resolved; an unknown one of a newer server stays a string. */
  readonly status: string;
  readonly ackedAt: string | null;
  readonly ackedByName: string | null;
  /** The incident it was grouped into: the probable root cause (A1 banner), when the server found one and the member may see it. */
  readonly cause: OverviewCause | null;
}

export interface OverviewKpis {
  readonly servicesTotal: number;
  readonly servicesOk: number;
  readonly openIncidents: number;
  readonly checksTotal: number;
  readonly mttaSeconds: number | null;
  readonly sslExpiring: number;
  readonly uptime30dPct: number | null;
  readonly sloTargetPct: number | null;
}

export interface OverviewSnapshot {
  readonly asOf: string;
  /** True when the company has more services in view than the answer holds (the first ones by name). */
  readonly truncated: boolean;
  readonly services: readonly OverviewService[];
  readonly incidents: readonly OverviewIncident[];
  readonly kpis: OverviewKpis;
}

export interface OverviewSource {
  load(request: { envId: string | null }, signal: AbortSignal): Promise<OverviewSnapshot>;
  /** Calls `onChange` whenever the snapshot may have changed (a poll tick, a pushed event); returns the unsubscribe. */
  subscribe(onChange: () => void): () => void;
}

export const DAYS = OVERVIEW_DAYS;
const CLIENT_OVERVIEW = toClient(Overview);
const DAY_STATES: readonly string[] = ['up', 'degraded', 'down', 'none'];
const STATES: readonly string[] = SERVICE_STATES;
const isState = (v: string): v is ServiceState => STATES.includes(v);
const isDay = (v: string): v is DayState => DAY_STATES.includes(v);
const RESOLVED: (typeof INCIDENT_STATUSES)[number] = 'resolved';
/** Check kinds of one service: the contract has 11; a newer server may add a few. */
const MAX_KINDS = 20;

const percent = (v: number | null): number | null => (v !== null && Number.isFinite(v) && v >= 0 ? Math.min(v, 100) : null);
const nonNegative = (v: number | null): number | null => (v !== null && Number.isFinite(v) && v >= 0 ? v : null);
const count = (v: number): number => (Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);

function time(v: string, what: string): string {
  if (Number.isNaN(Date.parse(v))) throw new TypeError(`overview: ${what} is not a time`);
  return v;
}

export function parseOverview(raw: unknown): OverviewSnapshot {
  const parsed = CLIENT_OVERVIEW.safeParse(raw);
  if (!parsed.success) throw new TypeError('overview: the answer does not match the contract');
  const o = parsed.data;
  const services = o.services.slice(0, MAX_OVERVIEW_SERVICES).map((s): OverviewService => ({
    id: s.id,
    name: s.name,
    state: isState(s.state) ? s.state : 'no_data',
    checkKinds: s.check_kinds.slice(0, MAX_KINDS),
    regions: s.regions.slice(0, MAX_OVERVIEW_REGIONS),
    agents: s.agents.slice(0, MAX_OVERVIEW_AGENTS).map((a) => ({ id: a.id, name: a.name === '' ? null : a.name })),
    days: s.days.slice(-OVERVIEW_DAYS).map((d): DayState => (isDay(d) ? d : 'none')),
    p95Ms: nonNegative(s.p95_ms),
    uptimePct: percent(s.uptime),
  }));
  const incidents = o.open_incidents
    .slice(0, MAX_OVERVIEW_INCIDENTS)
    .filter((i) => i.status !== RESOLVED)
    .map((i): OverviewIncident => ({
      id: i.id,
      number: i.number,
      title: i.title,
      serviceId: i.service_id,
      startedAt: time(i.opened_at, 'an incident start'),
      status: i.status,
      ackedAt: i.acked_at === null ? null : time(i.acked_at, 'an acknowledgement'),
      ackedByName: i.acked_by_name === null || i.acked_by_name === '' ? null : i.acked_by_name,
      cause: i.cause === null ? null : { incidentId: i.cause.incident_id, serviceId: i.cause.service_id, name: i.cause.name },
    }));
  const k = o.kpis;
  const total = count(k.services_total);
  return {
    asOf: time(o.as_of, 'the snapshot'),
    truncated: o.truncated,
    services,
    incidents,
    kpis: {
      servicesTotal: total,
      servicesOk: Math.min(count(k.services_ok), total),
      // the server counts every open incident; the list may be capped
      openIncidents: Math.max(count(k.open_incidents), incidents.length),
      checksTotal: count(k.checks_total),
      mttaSeconds: nonNegative(k.mtta),
      sslExpiring: count(k.ssl_expiring),
      uptime30dPct: percent(k.uptime),
      sloTargetPct: percent(k.slo_target),
    },
  };
}

export const DEFAULT_POLL_MS = 30_000;

export interface HttpOverviewOptions {
  readonly pollMs?: number;
}

/** The API of the overview; it polls until the WebSocket gateway exists (see the rules above). */
export function createHttpOverviewSource(api: ReturnType<typeof useApi>, options: HttpOverviewOptions = {}): OverviewSource {
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  return {
    load: ({ envId }, signal) => api.request({ path: '/overview', query: envId === null ? {} : { env: envId }, signal, parse: parseOverview }),
    subscribe(onChange) {
      const tick = (): void => { if (typeof document === 'undefined' || !document.hidden) onChange(); };
      const timer = setInterval(tick, pollMs);
      // TanStack refetches on window focus by itself, so there is no extra visibility listener here
      return () => { clearInterval(timer); };
    },
  };
}
