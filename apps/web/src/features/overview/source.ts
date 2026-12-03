import { INCIDENT_STATUSES, SERVICE_STATES, type ServiceState } from '@dozor/contracts/common';
import type { useApi } from '../../app/public';

/**
 * A1 / W1 / W2 (overview). There is NO overview endpoint in `packages/contracts` yet (services carry no state, no uptime and no
 * p95), so this file is the one place that states what the screen needs. ASSUMPTIONS, one place to change:
 *  - `GET /overview?env=<id>` answers one snapshot: {as_of, services[], incidents[], kpis}. The query key resource `overview` already
 *    exists in `app/api/invalidation.ts` (events check.result, service.state, incident.*, agent.status invalidate it).
 *  - `incidents` holds the OPEN incidents (status triggered | acknowledged) of the environment, as many as the server cares to send.
 *  - `services[].days` are the last 90 days, oldest first; a missing day is `none`. `state` is a contract `ServiceState`.
 *  - `where` and `check_kinds` are text of the server (a place, "HTTP", "Postgres"): shown as they are, not translated.
 *  - `kpis.mtta_seconds`, `uptime_30d_pct`, `slo_target_pct` are null when there is nothing to compute.
 *  - Live updates: there is no WebSocket gateway yet, so the HTTP source POLLS (`pollMs`, default 30 s, paused in a hidden tab).
 *    The screen only knows `subscribe()`: a WebSocket source replaces the poller by calling `onChange` on events.
 *  - The envelope parser is hand-written (states and statuses come from `@dozor/contracts/common`); it moves to a zod schema
 *    when T-032 adds the overview contract. Lists and strings are capped like the contract (MAX_* below).
 *  - Unknown values of a newer server are read tolerantly (an unknown state = no data, an unknown day = none); a row without
 *    id or name is dropped, a body that is not an object is an invalid answer.
 */
export type { ServiceState };
/** An open incident is any status but resolved. */
export type OpenIncidentStatus = Exclude<(typeof INCIDENT_STATUSES)[number], 'resolved'>;
export type DayState = 'up' | 'degraded' | 'down' | 'none';

export interface OverviewService {
  readonly id: string;
  readonly name: string;
  readonly where: string | null;
  readonly checkKinds: readonly string[];
  readonly state: ServiceState;
  readonly days: readonly DayState[];
  readonly p95Ms: number | null;
  /** Percent, 0..100; null = no data. */
  readonly uptimePct: number | null;
}

export interface OverviewIncident {
  readonly id: string;
  readonly number: number;
  readonly title: string;
  readonly startedAt: string;
  readonly status: OpenIncidentStatus;
  readonly ackedByName: string | null;
  /** Name of the probable root cause (a service), when the server found one. */
  readonly cause: string | null;
}

export interface OverviewKpis {
  readonly servicesTotal: number;
  readonly servicesOk: number;
  readonly checksTotal: number;
  readonly mttaSeconds: number | null;
  readonly sslExpiring: number;
  readonly uptime30dPct: number | null;
  readonly sloTargetPct: number | null;
}

export interface OverviewSnapshot {
  readonly asOf: string;
  readonly services: readonly OverviewService[];
  readonly incidents: readonly OverviewIncident[];
  readonly kpis: OverviewKpis;
}

export interface OverviewSource {
  load(request: { envId: string | null }, signal: AbortSignal): Promise<OverviewSnapshot>;
  /** Calls `onChange` whenever the snapshot may have changed (a poll tick, a pushed event); returns the unsubscribe. */
  subscribe(onChange: () => void): () => void;
}

const DAY_STATES: readonly string[] = ['up', 'degraded', 'down', 'none'];
export const DAYS = 90;
export const MAX_SERVICES = 1000;
export const MAX_INCIDENTS = 200;
export const MAX_KINDS = 20;
const MAX_TEXT = 300;
const MAX_KIND = 40;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, max = MAX_TEXT): string | null => (typeof v === 'string' && v !== '' && v.length <= max ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
const count = (v: unknown): number => Math.floor(num(v) ?? 0);

function parseService(raw: unknown): OverviewService | null {
  if (!isRecord(raw)) return null;
  const id = str(raw.id);
  const name = str(raw.name);
  if (id === null || name === null) return null;
  const state = (SERVICE_STATES as readonly unknown[]).includes(raw.state) ? (raw.state as ServiceState) : 'no_data';
  const days = (Array.isArray(raw.days) ? (raw.days as unknown[]).slice(-DAYS) : []).map((d): DayState => (typeof d === 'string' && DAY_STATES.includes(d) ? (d as DayState) : 'none'));
  const kinds = (Array.isArray(raw.check_kinds) ? (raw.check_kinds as unknown[]).slice(0, MAX_KINDS) : []).flatMap((k) => { const s = str(k, MAX_KIND); return s === null ? [] : [s]; });
  const uptime = num(raw.uptime_pct);
  return { id, name, where: str(raw.where), checkKinds: kinds, state, days, p95Ms: num(raw.p95_ms), uptimePct: uptime === null ? null : Math.min(uptime, 100) };
}

function parseIncident(raw: unknown): OverviewIncident | null {
  if (!isRecord(raw)) return null;
  const id = str(raw.id);
  const title = str(raw.title);
  const startedAt = str(raw.started_at);
  const number = num(raw.number);
  if (id === null || title === null || startedAt === null || number === null || Number.isNaN(new Date(startedAt).getTime())) return null;
  // only open incidents belong here; anything else of a newer server is not shown as one
  const status = INCIDENT_STATUSES.find((x): x is OpenIncidentStatus => x === raw.status && x !== 'resolved');
  if (status === undefined) return null;
  return { id, number: Math.floor(number), title, startedAt, status, ackedByName: str(raw.acked_by_name), cause: str(raw.cause) };
}

export function parseOverview(raw: unknown): OverviewSnapshot {
  if (!isRecord(raw)) throw new TypeError('overview: the answer is not an object');
  const rows = Array.isArray(raw.services) ? (raw.services as unknown[]).slice(0, MAX_SERVICES) : [];
  const services = rows.flatMap((r) => { const s = parseService(r); return s === null ? [] : [s]; });
  const open = Array.isArray(raw.incidents) ? (raw.incidents as unknown[]).slice(0, MAX_INCIDENTS) : [];
  const incidents = open.flatMap((r) => { const i = parseIncident(r); return i === null ? [] : [i]; });
  const k = isRecord(raw.kpis) ? raw.kpis : {};
  const total = count(k.services_total) || services.length;
  const uptime = num(k.uptime_30d_pct);
  return {
    asOf: str(raw.as_of) ?? new Date().toISOString(),
    services,
    incidents,
    kpis: {
      servicesTotal: total,
      servicesOk: Math.min(count(k.services_ok), total),
      checksTotal: count(k.checks_total),
      mttaSeconds: num(k.mtta_seconds),
      sslExpiring: count(k.ssl_expiring),
      uptime30dPct: uptime === null ? null : Math.min(uptime, 100),
      sloTargetPct: num(k.slo_target_pct),
    },
  };
}

export const DEFAULT_POLL_MS = 30_000;

export interface HttpOverviewOptions {
  readonly pollMs?: number;
}

/** The API of the overview; it polls until the WebSocket gateway exists (see the assumptions above). */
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
