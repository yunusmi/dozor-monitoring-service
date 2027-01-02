import { ApiError } from '../../app/public';
import { latestOf } from '../checks/cert';
import type { RawResult } from '../checks/contract';
import type { CreateRequest, ProbeAnswer, ProbeRequest, ServiceRecord, SetEnvRequest, UpdateRequest } from './contract';
import type { CheckRow, HistoryDay, HistoryItem, HistoryPage, ServiceRow, ServicesSource } from './source';

export interface FakeServices extends ServicesSource {
  readonly calls: {
    readonly list: { envId: string | null }[];
    readonly creates: { request: CreateRequest; key: string }[];
    readonly updates: { id: string; request: UpdateRequest }[];
    readonly removes: string[];
    readonly setEnvs: { id: string; envId: string; request: SetEnvRequest }[];
    readonly removeChecks: string[];
    readonly probes: ProbeRequest[];
    readonly history: { serviceId: string; envId: string | null; cursor: string | null }[];
    readonly latest: { checkId: string; envId: string; locations: readonly string[] }[];
  };
  /** The rows as they are now. */
  rows(): readonly ServiceRow[];
}

export type FakeCall = 'list' | 'get' | 'checks' | 'history' | 'create' | 'update' | 'remove' | 'setEnv' | 'removeCheck' | 'probe' | 'latest';

export interface FakeOptions {
  /** Called before every call; return an Error to fail it. */
  fail?: (call: FakeCall) => Error | null;
  delayMs?: number;
  /** Environments of the session: the fake services get an entry in each. */
  envs?: readonly { readonly id: string; readonly key: string }[];
  checks?: Readonly<Record<string, readonly CheckRow[]>>;
  history?: Readonly<Record<string, HistoryFixture>>;
  /** Raw results by check id, newest first, as `GET /checks/{id}/results` serves them (any environment); default: `sampleResults`. */
  results?: Readonly<Record<string, readonly RawResult[]>>;
  /** Decides a probe; default: a host ending in `.internal` or containing `down` does not answer. */
  reachable?: (host: string, port: number) => boolean;
  /** Milliseconds a probe takes, by host (to make an answer arrive late). */
  probeDelayMs?: (host: string) => number;
  /** Fixed "now" so that the certificate days are the same in every run. */
  now?: Date;
}

const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const STAMP = '2026-11-01T10:00:00.000Z';
export const FAKE_ENVS: readonly { id: string; key: string }[] = [
  { id: '00000000-0000-4000-8000-0000000000e1', key: 'production' },
  { id: '00000000-0000-4000-8000-0000000000e2', key: 'staging' },
];

const HOST: Readonly<Record<string, string>> = { production: '', staging: 'stage.', development: 'dev.' };

type Spec = readonly [name: string, type: string, owner: string | null, state: string | null, checks: number, deps: readonly string[]];

/** After the mockup S2 (Acme production). */
const SPECS: readonly Spec[] = [
  ['auth', 'http', 'Backend', 'ok', 3, ['postgresql', 'redis']],
  ['gateway', 'http', 'Backend', 'critical', 5, ['auth', 'rabbitmq']],
  ['external', 'http', 'Integrations', 'ok', 4, ['postgresql']],
  ['openai', 'http', 'ML', 'ok', 2, []],
  ['postgresql', 'postgres', 'Platform', 'ok', 1, []],
  ['redis', 'redis', 'Platform', 'ok', 2, []],
  ['rabbitmq', 'rabbitmq', 'Platform', 'warning', 2, []],
  ['main', 'server', 'Platform', 'ok', 3, []],
  ['nightly-report', 'cron', null, null, 1, []],
];

export function sampleServices(envs: readonly { id: string; key: string }[] = FAKE_ENVS): ServiceRow[] {
  const idOf = new Map(SPECS.map((s, i) => [s[0], uuid(i + 1)]));
  return SPECS.map(([name, type, owner, state, checks, deps], i) => ({
    id: uuid(i + 1),
    name,
    type,
    owner_team: owner,
    managed_by: null,
    envs: envs.map((e) => ({
      env_id: e.id,
      base_url: type === 'cron' ? null : type === 'http' ? `https://${HOST[e.key] ?? `${e.key}.`}${name}.acme.test` : `${HOST[e.key] ?? `${e.key}.`}${name}.internal:${type === 'postgres' ? 6432 : 5672}`,
      enabled: true,
    })),
    deps: deps.map((d) => ({ depends_on_id: idOf.get(d) ?? uuid(999), source: d === 'redis' ? 'traffic' : 'manual', confirmed: d !== 'redis' })),
    created_at: STAMP,
    summary: state === null ? null : { state, checks },
  }));
}

function bars(n: number, down: readonly number[] = []): ('up' | 'down')[] {
  return Array.from({ length: n }, (_, i) => (down.includes(i) ? 'down' : 'up'));
}

export function sampleChecks(): Record<string, CheckRow[]> {
  const check = (id: number, kind: string, extra: Partial<CheckRow>): CheckRow => ({ id: uuid(id), kind, severity: 'critical', intervalS: 30, envIds: null, runFrom: ['fra'], http: null, ssl: null, stats: null, ...extra });
  return {
    [uuid(2)]: [
      check(201, 'http', { http: { method: 'GET', path: '/api', status: '200', jsonPath: null, equals: null, maxMs: null }, stats: { p95Ms: 92, recent: bars(24) } }),
      check(202, 'http', { http: { method: 'GET', path: '/push-api/health', status: '200', jsonPath: 'body.status', equals: 'ok', maxMs: null }, stats: { p95Ms: 503, recent: bars(24, [22, 23]) } }),
      check(203, 'ssl', { intervalS: 21_600, ssl: { host: 'gateway.acme.test', port: 443, warnDays: 14, critDays: 3 } }),
    ],
    [uuid(1)]: [
      check(101, 'http', { http: { method: 'GET', path: '/health', status: '2xx', jsonPath: null, equals: null, maxMs: 2000 }, stats: { p95Ms: 41, recent: bars(24) } }),
      // the certificate of INC-146 of features/incidents/fake.ts (its root check, the same id)
      check(805, 'ssl', { severity: 'warning', intervalS: 21_600, ssl: { host: 'auth.acme.test', port: 443, warnDays: 14, critDays: 3 } }),
    ],
  };
}

/** After the mockup K4 (gateway): the newest result of the SSL check of the sample, from `fra`, with the certificate it saw. */
export function sampleResults(now: Date = new Date()): Record<string, RawResult[]> {
  const validTo = new Date(now.getTime() + 75 * 86_400_000 + 3_600_000).toISOString();
  const time = new Date(now.getTime() - 3_600_000).toISOString();
  const cert = { issuer: "Let's Encrypt R11", validTo, daysLeft: 75, san: ['gateway.acme.test', '*.gateway.acme.test'], tls: 'TLSv1.3' };
  return { [uuid(203)]: [{ time, location: 'fra', outcome: 'ok', error: null, cert }] };
}

/** The history of one service in the fake: the window and every item, served in pages of `pageSizes` (cycled; default 50 per page). */
export interface HistoryFixture {
  readonly uptime: number | null;
  readonly days: readonly HistoryDay[];
  readonly items: readonly HistoryItem[];
  /** Items per page, cycled: `[0, 1]` answers an empty page, then one item, and so on, each with a cursor while items are left. */
  readonly pageSizes?: readonly number[];
}

/** The 91 day cells of K6 that end on `last` (today, still running): `down` and `degraded` are indexes from the oldest day. */
export function historyDays(last: string, down: readonly number[] = [], degraded: readonly number[] = []): HistoryDay[] {
  const end = Date.parse(`${last}T00:00:00Z`);
  return Array.from({ length: 91 }, (_, i) => ({
    date: new Date(end - (90 - i) * 86_400_000).toISOString().slice(0, 10),
    state: down.includes(i) ? 'down' : degraded.includes(i) ? 'degraded' : 'up',
    uptime: down.includes(i) ? 97.1 : degraded.includes(i) ? 99.4 : 100,
    partial: i === 90,
  }));
}

/** After the mockup K6 (gateway): the heat map with its accented days and the four rows of the timeline, plus a deploy and a check change. */
export function sampleHistory(): HistoryFixture {
  const prod = FAKE_ENVS[0]?.id ?? '';
  // newest first, as the server sends them
  const items: HistoryItem[] = [
    { kind: 'incident', id: uuid(147), at: '2026-12-03T10:00:00Z', envId: prod, number: 147, title: '/push-api/health → 503', severity: 'critical', status: 'resolved', endedAt: '2026-12-03T10:14:00Z' },
    { kind: 'incident', id: uuid(144), at: '2026-11-27T09:10:00Z', envId: prod, number: 144, title: 'рост 5xx после 1.4.0', severity: 'critical', status: 'resolved', endedAt: '2026-11-27T09:58:00Z' },
    { kind: 'deploy', id: uuid(301), at: '2026-11-27T08:40:00Z', envId: prod, version: '1.4.0', deployedBy: 'github-actions', source: 'ci' },
    { kind: 'maintenance', id: uuid(401), at: '2026-11-12T01:00:00Z', title: 'API-шлюз', endedAt: '2026-11-12T01:20:00Z' },
    { kind: 'check_change', id: uuid(501), at: '2026-11-03T14:00:00Z', checkId: uuid(202), change: 'updated', checkKind: 'http', name: 'GET /push-api/health', fields: ['timeout_ms', 'expect'], actor: 'user' },
  ];
  return { uptime: 99.93, days: historyDays('2026-12-03', [61, 77, 89], [44, 62, 90]), items };
}

const CURSOR = /^p(\d{1,6})\.(\d{1,6})$/;

/** A page of a fixture from `cursor` (`p<offset>.<page>`): an unknown cursor is a 400 of the server. */
function historyPage(fixture: HistoryFixture, cursor: string | null): HistoryPage {
  const match = cursor === null ? null : CURSOR.exec(cursor);
  if (cursor !== null && match === null) throw new ApiError({ code: 'validation_failed', status: 400, message: 'bad cursor', field: 'cursor' });
  const offset = Number(match?.[1] ?? '0');
  const page = Number(match?.[2] ?? '0');
  const sizes = fixture.pageSizes ?? [50];
  const size = sizes[page % sizes.length] ?? 50;
  const items = fixture.items.slice(offset, offset + size);
  const end = offset + items.length;
  const days = fixture.days;
  return {
    from: `${days[0]?.date ?? '2026-09-04'}T00:00:00.000Z`,
    to: `${days.at(-1)?.date ?? '2026-12-03'}T12:00:00.000Z`,
    uptime: fixture.uptime,
    days,
    items,
    next: end < fixture.items.length ? `p${String(end)}.${String(page + 1)}` : null,
  };
}

function conflict(): ApiError {
  return new ApiError({ code: 'conflict', status: 409, message: 'already exists', field: 'body.name' });
}

const same = (a: string, b: string): boolean => a.normalize('NFC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase() === b.normalize('NFC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase();

/** Stand-in for the missing API (tests, demo mode): keeps the services in memory, enforces unique names like the server would. */
export function createFakeServicesSource(initial?: readonly ServiceRow[], options: FakeOptions = {}): FakeServices {
  const envs = options.envs ?? FAKE_ENVS;
  let rows: ServiceRow[] = [...(initial ?? sampleServices(envs))];
  // a copy: deleting a check or a service changes it
  const checks = new Map<string, readonly CheckRow[]>(Object.entries(options.checks ?? sampleChecks()));
  const history = options.history ?? { [uuid(2)]: sampleHistory() };
  const results = options.results ?? sampleResults(options.now);
  const reachable = options.reachable ?? ((host) => !host.endsWith('.internal') && !host.includes('down'));
  let next = 1000;
  const calls: FakeServices['calls'] = { list: [], creates: [], updates: [], removes: [], setEnvs: [], removeChecks: [], probes: [], history: [], latest: [] };

  const gate = async (call: FakeCall): Promise<void> => {
    if (options.delayMs !== undefined) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
    const failure = options.fail?.(call) ?? null;
    if (failure !== null) throw failure;
  };
  const find = (id: string): ServiceRow => {
    const row = rows.find((r) => r.id === id);
    if (row === undefined) throw new ApiError({ code: 'not_found', status: 404, message: 'no such service' });
    return row;
  };
  const record = (row: ServiceRow): ServiceRecord => {
    return { id: row.id, name: row.name, type: row.type, owner_team: row.owner_team, managed_by: row.managed_by, envs: row.envs, deps: row.deps, created_at: row.created_at };
  };

  return {
    calls,
    rows: () => rows,
    async list(envId) {
      calls.list.push({ envId });
      await gate('list');
      return envId === null ? rows : rows.filter((r) => r.envs.some((e) => e.env_id === envId));
    },
    async get(id) {
      await gate('get');
      return find(id);
    },
    async checks(serviceId) {
      await gate('checks');
      find(serviceId);
      return checks.get(serviceId) ?? [];
    },
    async history(serviceId, envId, cursor) {
      calls.history.push({ serviceId, envId, cursor });
      await gate('history');
      find(serviceId);
      return historyPage(history[serviceId] ?? { uptime: null, days: [], items: [] }, cursor);
    },
    async latest(checkId, envId, _signal, locations) {
      calls.latest.push({ checkId, envId, locations });
      await gate('latest');
      // the reduction of features/checks itself: the decisive result and the newest certificate of the current locations
      return latestOf(results[checkId] ?? [], locations);
    },
    async create(request, key) {
      calls.creates.push({ request, key });
      await gate('create');
      if (rows.some((r) => same(r.name, request.name))) throw conflict();
      next += 1;
      const row: ServiceRow = {
        id: uuid(next),
        name: request.name,
        type: request.type,
        owner_team: request.owner_team ?? null,
        managed_by: null,
        envs: request.envs.map((e) => ({ env_id: e.env_id, base_url: e.base_url, enabled: e.enabled })),
        deps: [],
        created_at: STAMP,
        summary: null,
      };
      rows = [...rows, row];
      return record(row);
    },
    async update(id, request) {
      calls.updates.push({ id, request });
      await gate('update');
      const row = find(id);
      if (request.name !== undefined && rows.some((r) => r.id !== id && same(r.name, request.name ?? ''))) throw conflict();
      const updated: ServiceRow = { ...row, name: request.name ?? row.name, owner_team: request.owner_team === undefined ? row.owner_team : request.owner_team };
      rows = rows.map((r) => (r.id === id ? updated : r));
      return record(updated);
    },
    async remove(id) {
      calls.removes.push(id);
      await gate('remove');
      find(id);
      // the cascade of the database: its checks go with it, and the edges of other services to it
      rows = rows.filter((r) => r.id !== id).map((r) => (r.deps.some((d) => d.depends_on_id === id) ? { ...r, deps: r.deps.filter((d) => d.depends_on_id !== id) } : r));
      checks.delete(id);
    },
    async setEnv(id, envId, request) {
      calls.setEnvs.push({ id, envId, request });
      await gate('setEnv');
      const row = find(id);
      if (!envs.some((e) => e.id === envId)) throw new ApiError({ code: 'not_found', status: 404, message: 'no such environment' });
      const entry = { env_id: envId, base_url: request.base_url, enabled: request.enabled };
      const known = row.envs.some((e) => e.env_id === envId);
      const updated: ServiceRow = { ...row, envs: known ? row.envs.map((e) => (e.env_id === envId ? entry : e)) : [...row.envs, entry] };
      rows = rows.map((r) => (r.id === id ? updated : r));
      return entry;
    },
    async removeCheck(id) {
      calls.removeChecks.push(id);
      await gate('removeCheck');
      const owner = [...checks].find(([, list]) => list.some((c) => c.id === id))?.[0];
      if (owner === undefined) throw new ApiError({ code: 'not_found', status: 404, message: 'no such check' });
      checks.set(owner, (checks.get(owner) ?? []).filter((c) => c.id !== id));
    },
    async probe(request): Promise<ProbeAnswer> {
      calls.probes.push(request);
      await gate('probe');
      const late = options.probeDelayMs?.(request.config.host) ?? 0;
      if (late > 0) await new Promise((resolve) => setTimeout(resolve, late));
      const ok = reachable(request.config.host, request.config.port);
      return {
        ok,
        status: null,
        latency_ms: ok ? 24 : null,
        phases: { dns: null, tcp: ok ? 24 : null, tls: null, ttfb: null },
        body_preview: null,
        assertions: [],
        error: ok ? null : 'connection refused',
      };
    },
  };
}
