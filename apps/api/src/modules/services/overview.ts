// The figures of the overview (A1) from check results and incidents (T-023). The API has no models for them (ApiModels are the
// core models), so they are read with raw statements of the scope: the `*_of_org` views of the results and `incidents`, under the RLS
// of the company. Everything is filtered by the environments shown (in scope and asked), counts included (Q-51).
import { objectView, type ViewedObject } from '@dozor/core/config';
import type { Member } from '../../app/index.ts';
import type { StoredService, Tenant } from './store.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const UPTIME_DAYS = 30;
const MAX_INCIDENTS = 200;

export interface Figures {
  /** Results counted for uptime over 30 days (total minus no_data) and the failed ones. */
  readonly counted: number;
  readonly failed: number;
  readonly p95: number | null;
  /** Results with data in the last 24 hours (hourly aggregate, total minus no_data). */
  readonly recent: number;
}

const num = (value: unknown): number => (value === null || value === undefined ? 0 : Number(value));

/** Uptime over 30 days and p95 over 24 hours per service, from the results of its checks in the environments shown. */
export async function serviceFigures(tenant: Tenant, serviceIds: readonly string[], envIds: readonly string[], now: Date): Promise<Map<string, Figures>> {
  const out = new Map<string, Figures>();
  if (serviceIds.length === 0 || envIds.length === 0) return out;
  const uptime = await tenant.query(
    `SELECT c.service_id, sum(u.total) AS total, sum(u.failed) AS failed, sum(u.no_data) AS no_data
       FROM public.uptime_daily_of_org u JOIN public.checks c ON c.org_id = u.org_id AND c.id = u.check_id
      WHERE u.bucket >= $1 AND u.env_id = ANY ($2::uuid[]) AND c.service_id = ANY ($3::uuid[])
      GROUP BY c.service_id`,
    [new Date(now.getTime() - UPTIME_DAYS * DAY_MS), [...envIds], [...serviceIds]],
  );
  // p95 from the hourly aggregate (`histogram(latency_ms, 0, 10000, 100)`: one bucket below 0, 100 buckets of 100 ms, one at 10 s
  // and above), never from the raw rows: the overview is the home page.
  const hours = await tenant.query(
    `SELECT c.service_id, h.total, h.no_data, h.latency_max, h.latency_histogram
       FROM public.check_results_1h_of_org h JOIN public.checks c ON c.org_id = h.org_id AND c.id = h.check_id
      WHERE h.bucket >= $1 AND h.env_id = ANY ($2::uuid[]) AND c.service_id = ANY ($3::uuid[])`,
    [new Date(now.getTime() - DAY_MS), [...envIds], [...serviceIds]],
  );
  const recent = new Map<string, { results: number; max: number | null; histogram: number[] }>();
  for (const row of hours) {
    const id = String(row['service_id']);
    const entry = recent.get(id) ?? { results: 0, max: null, histogram: [] };
    // Results with data only: a service whose last 24 hours are all no_data (an agent offline) knows nothing about now.
    entry.results += num(row['total']) - num(row['no_data']);
    const peak = row['latency_max'];
    if (peak !== null && peak !== undefined && Number.isFinite(Number(peak))) entry.max = Math.max(entry.max ?? 0, Number(peak));
    const buckets = row['latency_histogram'];
    if (Array.isArray(buckets)) buckets.forEach((count, i) => (entry.histogram[i] = (entry.histogram[i] ?? 0) + num(count)));
    recent.set(id, entry);
  }
  const ids = new Set([...uptime.map((row) => String(row['service_id'])), ...recent.keys()]);
  for (const id of ids) {
    const u = uptime.find((row) => String(row['service_id']) === id);
    const l = recent.get(id);
    out.set(id, {
      counted: num(u?.['total']) - num(u?.['no_data']),
      failed: num(u?.['failed']),
      p95: l === undefined ? null : percentileOf(l.histogram, 0.95, l.max),
      recent: l?.results ?? 0,
    });
  }
  return out;
}

const BUCKET_MS = 100;
const TOP_MS = 10_000;

/**
 * A percentile of a Timescale histogram (index 0: below 0, 1..100: [100 (i-1), 100 i) ms, 101: 10 s and above), interpolated
 * linearly inside its bucket; null for an empty one. `max` (the largest latency of the same rows) caps the answer: interpolation
 * inside a 100 ms bucket must never put the percentile above the slowest answer.
 */
export function percentileOf(histogram: readonly number[], q: number, max: number | null = null): number | null {
  const value = rawPercentile(histogram, q);
  return value === null || max === null || !Number.isFinite(max) ? value : Math.min(value, Math.max(0, Math.round(max)));
}

function rawPercentile(histogram: readonly number[], q: number): number | null {
  const total = histogram.reduce((sum, n) => sum + n, 0);
  if (total <= 0) return null;
  const target = q * total;
  let seen = 0;
  for (let i = 0; i < histogram.length; i++) {
    const count = histogram[i] ?? 0;
    if (count > 0 && seen + count >= target) {
      if (i === 0) return 0;
      if (i > TOP_MS / BUCKET_MS) return TOP_MS;
      return Math.round((i - 1) * BUCKET_MS + ((target - seen) / count) * BUCKET_MS);
    }
    seen += count;
  }
  return TOP_MS;
}

export const uptimeOf = (counted: number, failed: number): number | null =>
  counted <= 0 ? null : Math.round((10000 * (counted - failed)) / counted) / 100;

export interface OpenIncident {
  readonly id: string;
  readonly number: number;
  readonly serviceId: string | null;
  readonly envId: string;
  readonly severity: 'warning' | 'critical';
  readonly status: 'triggered' | 'acknowledged';
  readonly startedAt: Date;
}

/**
 * Open incidents of the environments shown that the member sees (objectView: an incident of a service needs its environment to be
 * one of the service's too). `serviceEnvs`: the environments of every service the incidents name.
 */
export async function openIncidents(tenant: Tenant, member: Member, envIds: readonly string[], companyEnvIds: readonly string[], serviceEnvs: (ids: readonly string[]) => Promise<Map<string, readonly string[]>>): Promise<OpenIncident[]> {
  if (envIds.length === 0) return [];
  const rows = await tenant.query(
    `SELECT id, number, root_service_id, env_id, severity, status, started_at FROM public.incidents
      WHERE status <> 'resolved' AND env_id = ANY ($1::uuid[]) ORDER BY started_at DESC, id DESC LIMIT 1000`,
    [[...envIds]],
  );
  const incidents: OpenIncident[] = rows.map((row) => ({
    id: String(row['id']),
    number: Number(row['number']),
    serviceId: typeof row['root_service_id'] === 'string' ? row['root_service_id'] : null,
    envId: String(row['env_id']),
    severity: row['severity'] === 'warning' ? 'warning' : 'critical',
    status: row['status'] === 'acknowledged' ? 'acknowledged' : 'triggered',
    startedAt: new Date(String(row['started_at'])),
  }));
  const envsOf = await serviceEnvs([...new Set(incidents.flatMap((i) => (i.serviceId === null ? [] : [i.serviceId])))]);
  return incidents.filter((incident) => {
    const object: ViewedObject =
      incident.serviceId === null
        ? { kind: 'incident', envIds: [incident.envId], service: 'none' }
        : { kind: 'incident', envIds: [incident.envId], serviceEnvIds: [...(envsOf.get(incident.serviceId) ?? [])] };
    return objectView(member, object, companyEnvIds).visible;
  });
}

/** State of a service: its worst open incident, else `ok` with a result in the last 24 hours, else `no_data`. */
export function stateOf(serviceId: string, incidents: readonly OpenIncident[], figures: Figures | undefined): 'ok' | 'warning' | 'critical' | 'no_data' {
  const own = incidents.filter((i) => i.serviceId === serviceId);
  if (own.some((i) => i.severity === 'critical')) return 'critical';
  if (own.length > 0) return 'warning';
  // Without a result in the last 24 hours nothing is known about now, whatever the 30 days say.
  return figures !== undefined && figures.recent > 0 ? 'ok' : 'no_data';
}

export const MAX_OVERVIEW_INCIDENTS = MAX_INCIDENTS;

export function envsByService(services: readonly StoredService[]): Map<string, readonly string[]> {
  return new Map(services.map((s) => [s.id, s.envs.map((e) => e.envId)]));
}
