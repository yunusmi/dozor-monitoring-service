import { ApiError } from '../../app/public';
import type { CreateRequest, ProbeAnswer, ProbeRequest, ServiceRecord, UpdateRequest } from './contract';
import type { CheckRow, HistoryRecord, ServiceRow, ServicesSource } from './source';

export interface FakeServices extends ServicesSource {
  readonly calls: {
    readonly list: { envId: string | null }[];
    readonly creates: { request: CreateRequest; key: string }[];
    readonly updates: { id: string; request: UpdateRequest }[];
    readonly probes: ProbeRequest[];
  };
  /** The rows as they are now. */
  rows(): readonly ServiceRow[];
}

export type FakeCall = 'list' | 'get' | 'checks' | 'history' | 'create' | 'update' | 'probe';

export interface FakeOptions {
  /** Called before every call; return an Error to fail it. */
  fail?: (call: FakeCall) => Error | null;
  delayMs?: number;
  /** Environments of the session: the fake services get an entry in each. */
  envs?: readonly { readonly id: string; readonly key: string }[];
  checks?: Readonly<Record<string, readonly CheckRow[]>>;
  history?: Readonly<Record<string, HistoryRecord>>;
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

/** After the mockup S2 (PadelApp production). */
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
      base_url: type === 'cron' ? null : type === 'http' ? `https://${HOST[e.key] ?? `${e.key}.`}${name}.padelapp.club` : `${HOST[e.key] ?? `${e.key}.`}${name}.internal:${type === 'postgres' ? 6432 : 5672}`,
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

export function sampleChecks(now: Date = new Date()): Record<string, CheckRow[]> {
  const check = (id: number, kind: string, extra: Partial<CheckRow>): CheckRow => ({ id: uuid(id), kind, severity: 'critical', intervalS: 30, envIds: null, http: null, ssl: null, stats: null, cert: null, ...extra });
  const in75 = new Date(now.getTime() + 75 * 86_400_000).toISOString();
  return {
    [uuid(2)]: [
      check(201, 'http', { http: { method: 'GET', path: '/api', status: '200', jsonPath: null, equals: null, maxMs: null }, stats: { p95Ms: 92, recent: bars(24) } }),
      check(202, 'http', { http: { method: 'GET', path: '/push-api/health', status: '200', jsonPath: 'body.status', equals: 'ok', maxMs: null }, stats: { p95Ms: 503, recent: bars(24, [22, 23]) } }),
      check(203, 'ssl', { intervalS: 21_600, ssl: { host: 'gateway.padelapp.club', port: 443, warnDays: 14, critDays: 3 }, cert: { issuer: "Let's Encrypt R11", expiresAt: in75 } }),
    ],
    [uuid(1)]: [check(101, 'http', { http: { method: 'GET', path: '/health', status: '2xx', jsonPath: null, equals: null, maxMs: 2000 }, stats: { p95Ms: 41, recent: bars(24) } })],
  };
}

export function sampleHistory(): HistoryRecord {
  const down = [87, 81, 69];
  const degraded = [60, 45];
  const start = Date.parse('2026-09-04T00:00:00Z');
  return {
    uptime90d: 99.93,
    days: Array.from({ length: 90 }, (_, i) => ({
      date: new Date(start + i * 86_400_000).toISOString().slice(0, 10),
      state: down.includes(i) ? 'down' : degraded.includes(i) ? 'degraded' : 'up',
      uptime: down.includes(i) ? 97.1 : degraded.includes(i) ? 99.4 : 100,
    })),
    incidents: [
      { id: 'INC-147', title: 'INC-147 · /push-api/health → 503', startedAt: '2026-12-03T10:00:00Z', durationS: 840, kind: 'incident' },
      { id: 'INC-144', title: 'INC-144 · рост 5xx после 1.4.0', startedAt: '2026-11-27T09:10:00Z', durationS: 2880, kind: 'incident' },
      { id: 'MW-3', title: 'Плановые работы · API-шлюз', startedAt: '2026-11-12T01:00:00Z', durationS: 1200, kind: 'maintenance' },
      { id: 'DEG-9', title: 'Деградация · p95 > 2 с', startedAt: '2026-11-03T14:00:00Z', durationS: 660, kind: 'degradation' },
    ],
  };
}

function conflict(): ApiError {
  return new ApiError({ code: 'conflict', status: 409, message: 'already exists', field: 'name' });
}

const same = (a: string, b: string): boolean => a.normalize('NFC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase() === b.normalize('NFC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase();

/** Stand-in for the missing API (tests, demo mode): keeps the services in memory, enforces unique names like the server would. */
export function createFakeServicesSource(initial?: readonly ServiceRow[], options: FakeOptions = {}): FakeServices {
  const envs = options.envs ?? FAKE_ENVS;
  let rows: ServiceRow[] = [...(initial ?? sampleServices(envs))];
  const checks = options.checks ?? sampleChecks(options.now);
  const history = options.history ?? { [uuid(2)]: sampleHistory() };
  const reachable = options.reachable ?? ((host) => !host.endsWith('.internal') && !host.includes('down'));
  let next = 1000;
  const calls: FakeServices['calls'] = { list: [], creates: [], updates: [], probes: [] };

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
      return checks[serviceId] ?? [];
    },
    async history(serviceId) {
      await gate('history');
      find(serviceId);
      return history[serviceId] ?? { uptime90d: null, days: [], incidents: [] };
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
