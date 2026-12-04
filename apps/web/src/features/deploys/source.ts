import { Deploy } from '@dozor/contracts/deploys';
import { toClient } from '@dozor/contracts/common';
import { isRecord, num, readPages, str, time, whole, type Api } from '../slo/shared';

/**
 * K5 (deploys) and K3 (metrics) of a service. The contract (T-154) has `POST /deploys`, `GET /services/{id}/deploys` and `GET /services/{id}/metrics`; the
 * shapes below are the ones the web reads and the server answers:
 *
 *   GET /services/{id}                      -> {id, name}                                   (the heading; in the contract)
 *   GET /services/{id}/deploys?env=<id>     -> page of the contract `Deploy` rows {id, env_id, service_id, version, deployed_by, source: "ci"|"manual", at}
 *                                              newest first; a row MAY also carry `message: string|null` (the commit or release note) and
 *                                              `first_incident: {title: string, after_s: int} | null` = the first incident of the service within 24 h after the
 *                                              deploy (null: none; a missing field: not known, nothing is said).
 *   GET /services/{id}/metrics?env=<id>&range=1h|24h|7d
 *       -> {source: {kind: "checks", metrics: string[]} | null,   null = the service has no checks (empty state)
 *           points: [{at, p50_ms, p95_ms, p99_ms, rps, err_pct}],   ascending, at most 200, p50 <= p95 <= p99 (a row that breaks it is dropped)
 *           summary: {rps, rps_prev, p95_ms, err_pct, err_pct_after_deploy|null, sql_p95_ms|null},
 *           routes: [{route, rps, p95_ms, err_pct}]}                at most 50, the server sorts them (slow and failing first)
 *   POST /deploys {service, env, version[, deployed_by]}  (deployed_by is for CI tokens only, the server stamps a person; in the contract, minRole engineer, scope deploys:write; the screen sends ids, `source` is "manual" by the server)
 *
 * The numbers are PROBES of the checks of the service, not its traffic (Q-81 is open): `rps` is probes per second, `err_pct` the percent (0..100) of failed probes, a route is a check; the screen never turns a missing number into 0 (it says "no data"). Metrics older than 7 days are not offered.
 */
export type MetricsRange = '1h' | '24h' | '7d';

export interface DeployRow {
  readonly id: string;
  readonly envId: string;
  readonly version: string;
  readonly deployedBy: string;
  readonly source: 'ci' | 'manual';
  readonly atMs: number;
  /** undefined: the server did not say; null: nothing followed. */
  readonly message: string | null;
  readonly firstIncident: { readonly title: string; readonly afterS: number } | null | undefined;
}

export interface MetricPoint {
  readonly atMs: number;
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
  readonly rps: number;
  readonly errPct: number;
}

export interface RouteMetric {
  readonly route: string;
  readonly rps: number;
  readonly p95: number | null;
  readonly errPct: number | null;
}

export interface MetricsSnapshot {
  /** null: no metrics source is connected for this service. */
  readonly source: { readonly kind: string; readonly metrics: readonly string[] } | null;
  readonly points: readonly MetricPoint[];
  readonly summary: { readonly rps: number | null; readonly rpsPrev: number | null; readonly p95: number | null; readonly errPct: number | null; readonly errPctAfterDeploy: number | null; readonly sqlP95: number | null };
  readonly routes: readonly RouteMetric[];
}

export interface DeployMark {
  readonly serviceId: string;
  readonly envId: string;
  readonly version: string;
  /** Not sent for a person: the server stamps who is signed in. */
  readonly deployedBy?: string;
}

export interface ServiceOpsSource {
  service(id: string, signal: AbortSignal): Promise<{ readonly id: string; readonly name: string }>;
  deploys(serviceId: string, envId: string | null, signal: AbortSignal): Promise<readonly DeployRow[]>;
  metrics(serviceId: string, envId: string | null, range: MetricsRange, signal: AbortSignal): Promise<MetricsSnapshot>;
  mark(input: DeployMark, idempotencyKey: string): Promise<DeployRow>;
}

const CLIENT_DEPLOY = toClient(Deploy);

export function parseDeploy(raw: unknown): DeployRow | null {
  const parsed = CLIENT_DEPLOY.safeParse(raw);
  if (!parsed.success || !isRecord(raw)) return null;
  const d = parsed.data;
  const atMs = Date.parse(d.at);
  if (Number.isNaN(atMs)) return null;
  const incident = raw['first_incident'];
  let firstIncident: DeployRow['firstIncident'];
  if (incident === null) firstIncident = null;
  else if (isRecord(incident) && str(incident['title']) !== null && whole(incident['after_s']) !== null) firstIncident = { title: str(incident['title']) ?? '', afterS: whole(incident['after_s']) ?? 0 };
  else firstIncident = undefined;
  return { id: d.id, envId: d.env_id, version: d.version, deployedBy: d.deployed_by, source: d.source === 'ci' ? 'ci' : 'manual', atMs, message: str(raw['message']), firstIncident };
}

const nonNeg = (v: unknown): number | null => { const n = num(v); return n !== null && n >= 0 ? n : null; };

export function parseMetrics(raw: unknown): MetricsSnapshot {
  if (!isRecord(raw) || !Array.isArray(raw['points']) || !Array.isArray(raw['routes']) || !isRecord(raw['summary'])) throw new TypeError('metrics: unreadable answer');
  const src = raw['source'];
  const source = isRecord(src) && str(src['kind']) !== null ? { kind: str(src['kind']) ?? '', metrics: Array.isArray(src['metrics']) ? (src['metrics'] as unknown[]).filter((m): m is string => typeof m === 'string').slice(0, 10) : [] } : null;
  const points: MetricPoint[] = [];
  for (const p of (raw['points'] as unknown[]).slice(0, 200)) {
    if (!isRecord(p)) continue;
    const [atMs, p50, p95, p99, rps, errPct] = [time(p['at']), nonNeg(p['p50_ms']), nonNeg(p['p95_ms']), nonNeg(p['p99_ms']), nonNeg(p['rps']), nonNeg(p['err_pct'])];
    if (atMs === null || p50 === null || p95 === null || p99 === null || rps === null || errPct === null || p50 > p95 || p95 > p99) continue;
    points.push({ atMs, p50, p95, p99, rps, errPct });
  }
  points.sort((a, b) => a.atMs - b.atMs);
  const routes: RouteMetric[] = [];
  for (const r of (raw['routes'] as unknown[]).slice(0, 50)) {
    if (!isRecord(r)) continue;
    const route = str(r['route']);
    const rps = nonNeg(r['rps']);
    if (route !== null && rps !== null) routes.push({ route, rps, p95: nonNeg(r['p95_ms']), errPct: nonNeg(r['err_pct']) });
  }
  const s = raw['summary'];
  return {
    source, points, routes,
    summary: { rps: nonNeg(s['rps']), rpsPrev: nonNeg(s['rps_prev']), p95: nonNeg(s['p95_ms']), errPct: nonNeg(s['err_pct']), errPctAfterDeploy: nonNeg(s['err_pct_after_deploy']), sqlP95: nonNeg(s['sql_p95_ms']) },
  };
}

export function createHttpServiceOpsSource(api: Api): ServiceOpsSource {
  const env = (envId: string | null): Record<string, string> => (envId === null ? {} : { env: envId });
  const base = (id: string): string => `/services/${encodeURIComponent(id)}`;
  return {
    service: (id, signal) => api.request({
      path: base(id), signal,
      parse: (raw) => {
        const sid = isRecord(raw) ? str(raw['id']) : null;
        const name = isRecord(raw) ? str(raw['name']) : null;
        if (sid === null || name === null) throw new TypeError('service: unreadable');
        return { id: sid, name };
      },
    }),
    deploys: (serviceId, envId, signal) => readPages(api, `${base(serviceId)}/deploys`, signal, parseDeploy, env(envId)),
    metrics: (serviceId, envId, range, signal) => api.request({ path: `${base(serviceId)}/metrics`, query: { ...env(envId), range }, signal, parse: parseMetrics }),
    mark: (input, idempotencyKey) =>
      api.request({
        method: 'POST', path: '/deploys', idempotencyKey,
        body: { service: input.serviceId, env: input.envId, version: input.version, ...(input.deployedBy === undefined ? {} : { deployed_by: input.deployedBy }) },
        parse: (raw) => {
          const row = parseDeploy(raw);
          if (row === null) throw new TypeError('deploy: unreadable');
          return row;
        },
      }),
  };
}
