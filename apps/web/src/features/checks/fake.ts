import { ApiError } from '../../app/public';
import type { AgentInfo, CreateBody, SecretInfo, ServiceInfo, StoredCheck, TestOutcome } from './contract';
import type { LatestResult, SeenCert } from './cert';
import type { CheckFormSource } from './source';

export type FakeCall = 'service' | 'agents' | 'secrets' | 'test' | 'create' | 'check' | 'update' | 'latest';

export interface FakeOptions {
  delayMs?: number;
  /** Called before every call; return an Error to fail it. */
  fail?: (call: FakeCall) => Error | null;
  /** Decides a test run; default: passes (a host that contains `down` does not). */
  outcome?: (body: unknown) => TestOutcome;
  service?: ServiceInfo;
  agents?: readonly AgentInfo[];
  secrets?: readonly SecretInfo[];
  /** Saved checks the edit mode reads (default: FAKE_CHECKS); an id that is not there answers 404. */
  checks?: readonly StoredCheck[];
  /** K4: the decisive recent result of a check in an environment (default: none in the window). */
  latest?: (checkId: string, envId: string) => LatestResult | null;
  /** K4: the newest certificate the API served on the recent results of a check in an environment (default: none). */
  cert?: (checkId: string, envId: string) => SeenCert | null;
}

export interface FakeCheckForm extends CheckFormSource {
  readonly calls: {
    readonly tests: unknown[];
    readonly creates: { serviceId: string; body: CreateBody; key: string }[];
    readonly updates: { id: string; body: Readonly<Record<string, unknown>> }[];
    readonly latest: { checkId: string; envId: string }[];
  };
}

const ENV_PROD = '00000000-0000-4000-8000-0000000000e1';
const ENV_STAGE = '00000000-0000-4000-8000-0000000000e2';
export const FAKE_SERVICE: ServiceInfo = {
  id: '00000000-0000-4000-8000-000000000a01',
  name: 'gateway',
  envs: [
    { envId: ENV_PROD, baseUrl: 'https://gateway.padelapp.club', enabled: true, label: 'production' },
    { envId: ENV_STAGE, baseUrl: 'https://gateway.stage.padelapp.club', enabled: true, label: 'staging' },
  ],
};
export const FAKE_AGENTS: readonly AgentInfo[] = [{ id: '00000000-0000-4000-8000-000000000b01', name: 'acme-dc-1', envIds: [ENV_PROD], online: true }];
export const FAKE_SECRETS: readonly SecretInfo[] = [
  { name: 'pg-monitor-password', type: 'password' },
  { name: 'redis-password', type: 'password' },
  { name: 'rabbitmq-admin', type: 'login' },
  { name: 'kafka-mon', type: 'login' },
  { name: 'gateway-health-token', type: 'token' },
  { name: 'k8s-token', type: 'token' },
  { name: 'yc-root-ca', type: 'ca_cert' },
];

/** Saved checks of FAKE_SERVICE after the mockups S4 and G1: an HTTP endpoint and a Postgres check through the agent. */
export const FAKE_CHECKS: readonly StoredCheck[] = [
  {
    id: '00000000-0000-4000-8000-000000000c01',
    serviceId: FAKE_SERVICE.id,
    kind: 'http',
    config: { method: 'GET', path: '/push-api/health', expect: { status: 200, json_path: '$.status', equals: 'ok', max_ms: 2000 }, headers: [{ k: 'Authorization', secret: 'gateway-health-token', prefix: 'Bearer ' }, { k: 'X-Trace', v: 'dozor' }] },
    severity: 'critical',
    intervalS: 30,
    timeoutMs: 5000,
    runFrom: ['fra', 'hel', 'msk'],
    envIds: null,
    minLocations: 2,
  },
  {
    id: '00000000-0000-4000-8000-000000000c02',
    serviceId: FAKE_SERVICE.id,
    kind: 'postgres',
    config: { host: 'rc1a-pg.mdb.yandexcloud.net', port: 6432, db: 'padel', user: 'monitor_ro', password: { secret: 'pg-monitor-password' }, ssl: true, reject_unauthorized: false, ca: { secret: 'yc-root-ca' } },
    severity: 'warning',
    intervalS: 60,
    timeoutMs: 5000,
    runFrom: ['agent:00000000-0000-4000-8000-000000000b01'],
    envIds: [ENV_PROD],
    minLocations: 1,
  },
];

const passed = (): TestOutcome => ({
  ok: true,
  status: 200,
  latencyMs: 84,
  phases: { dns: 4, tcp: 11, tls: 23, ttfb: 46 },
  bodyPreview: '{\n  "status": "ok",\n  "version": "1.4.2"\n}',
  assertions: [{ name: 'status = 200', ok: true }],
  error: null,
});

/** Stand-in for the missing API (tests, demo mode). */
export function createFakeCheckFormSource(options: FakeOptions = {}): FakeCheckForm {
  const calls: FakeCheckForm['calls'] = { tests: [], creates: [], updates: [], latest: [] };
  const saved = new Map((options.checks ?? FAKE_CHECKS).map((c) => [c.id, c]));
  const gone = (): ApiError => new ApiError({ code: 'not_found', status: 404, message: 'not found' });
  const enter = async (call: FakeCall): Promise<void> => {
    if (options.delayMs !== undefined) await new Promise((r) => setTimeout(r, options.delayMs));
    const failure = options.fail?.(call) ?? null;
    if (failure !== null) throw failure;
  };
  let next = 1;
  return {
    calls,
    async latest(checkId, envId) {
      calls.latest.push({ checkId, envId });
      await enter('latest');
      return { result: options.latest?.(checkId, envId) ?? null, cert: options.cert?.(checkId, envId) ?? null };
    },
    async service() {
      await enter('service');
      return options.service ?? FAKE_SERVICE;
    },
    async agents() {
      await enter('agents');
      return options.agents ?? FAKE_AGENTS;
    },
    async secrets() {
      await enter('secrets');
      return options.secrets ?? FAKE_SECRETS;
    },
    async test(body) {
      calls.tests.push(body);
      await enter('test');
      if (options.outcome !== undefined) return options.outcome(body);
      if (JSON.stringify(body).includes('down')) return { ...passed(), ok: false, status: null, latencyMs: null, error: 'connection refused', assertions: [], bodyPreview: null };
      return passed();
    },
    async create(serviceId, body, key) {
      calls.creates.push({ serviceId, body, key });
      await enter('create');
      if (serviceId !== FAKE_SERVICE.id && options.service === undefined) throw new ApiError({ code: 'not_found', status: 404, message: 'not found' });
      return { id: `00000000-0000-4000-8000-${String(next++).padStart(12, '0')}` };
    },
    async check(id) {
      await enter('check');
      const found = saved.get(id);
      if (found === undefined) throw gone();
      return found;
    },
    async update(id, body) {
      calls.updates.push({ id, body });
      await enter('update');
      const found = saved.get(id);
      if (found === undefined) throw gone();
      const read = (key: string): unknown => body[key];
      const config = read('config');
      const next: StoredCheck = {
        ...found,
        ...(typeof config === 'object' && config !== null && !Array.isArray(config) ? { config: Object.fromEntries(Object.entries(config)) } : {}),
        ...(typeof read('severity') === 'string' ? { severity: String(read('severity')) } : {}),
        ...(typeof read('interval_s') === 'number' ? { intervalS: Number(read('interval_s')) } : {}),
        ...(typeof read('timeout_ms') === 'number' ? { timeoutMs: Number(read('timeout_ms')) } : {}),
        ...(typeof read('min_locations') === 'number' ? { minLocations: Number(read('min_locations')) } : {}),
      };
      saved.set(id, next);
      return next;
    },
  };
}
