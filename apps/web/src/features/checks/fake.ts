import { ApiError } from '../../app/public';
import { testBodyIsValid, type AgentInfo, type CreateBody, type SecretInfo, type ServiceInfo, type StoredCheck, type TestOutcome } from './contract';
import type { LatestResult, SeenCert } from './cert';
import type { PickableService, ServicePickSource } from './pick';
import type { CheckFormSource } from './source';

export type FakeCall = 'service' | 'agents' | 'secrets' | 'test' | 'create' | 'check' | 'update' | 'remove' | 'latest';

export interface FakeOptions {
  delayMs?: number;
  /** Called before every call; return an Error to fail it. */
  fail?: (call: FakeCall) => Error | null;
  /** Decides a test run; default: passes (a host that contains `down` does not). */
  outcome?: (body: unknown) => TestOutcome;
  service?: ServiceInfo;
  /** T-390: several services, read and saved to by id (an id that is not there answers 404); wins over `service`. */
  services?: readonly ServiceInfo[];
  agents?: readonly AgentInfo[];
  secrets?: readonly SecretInfo[];
  /** T-410: whether a secret has a value in an environment (a test through an agent refuses one without); default: every secret has. */
  secretHasValue?: (name: string, envId: string) => boolean;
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
    readonly removes: string[];
    readonly latest: { checkId: string; envId: string }[];
  };
}

const ENV_PROD = '00000000-0000-4000-8000-0000000000e1';
const ENV_STAGE = '00000000-0000-4000-8000-0000000000e2';
export const FAKE_SERVICE: ServiceInfo = {
  id: '00000000-0000-4000-8000-000000000a01',
  name: 'gateway',
  managedBy: null,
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

const isObject = (v: unknown): v is Readonly<Record<string, unknown>> => typeof v === 'object' && v !== null && !Array.isArray(v);

const passed = (): TestOutcome => ({
  ok: true,
  status: 200,
  latencyMs: 84,
  phases: { dns: 4, tcp: 11, tls: 23, ttfb: 46 },
  bodyPreview: '{\n  "status": "ok",\n  "version": "1.4.2"\n}',
  assertions: [{ name: 'status = 200', ok: true }],
  error: null,
});

const refused = (message: string, field: string): ApiError => new ApiError({ code: 'validation_failed', status: 400, message, field });

/** The secrets a test config references by name, with the field the API names when it refuses one (checks/secrets.ts secretRefs). */
function secretRefs(config: unknown): { readonly name: string; readonly path: string }[] {
  if (!isObject(config)) return [];
  const refs: { name: string; path: string }[] = [];
  for (const [key, value] of Object.entries(config)) {
    if (isObject(value) && typeof value['secret'] === 'string') refs.push({ name: value['secret'], path: `body.config.${key}.secret` });
  }
  const headers = config['headers'];
  if (Array.isArray(headers)) {
    headers.forEach((h: unknown, index) => {
      if (isObject(h) && typeof h['secret'] === 'string') refs.push({ name: h['secret'], path: `body.config.headers.${String(index)}.secret` });
    });
  }
  return refs;
}

/**
 * A test through an agent as the API runs it (T-410, checks.controller agentTestOf): an agent of another company is refused on
 * `body.run_from`, one not registered in the environment on `body.env_id`, a secret with no value there on its field (400); an agent
 * that is not online answers `agent_offline` at once. Null: the agent runs it (the outcome is decided as for the cloud).
 */
function agentRefusal(body: Readonly<Record<string, unknown>>, runFrom: string, options: FakeOptions): TestOutcome | null {
  const id = runFrom.slice('agent:'.length).toLowerCase();
  const agent = (options.agents ?? FAKE_AGENTS).find((a) => a.id.toLowerCase() === id);
  if (agent === undefined) throw refused('not an agent of this company', 'body.run_from');
  const envId = typeof body['env_id'] === 'string' ? body['env_id'].toLowerCase() : '';
  if (!agent.envIds.some((e) => e.toLowerCase() === envId)) throw refused('the agent does not run checks in this environment', 'body.env_id');
  const known = new Set((options.secrets ?? FAKE_SECRETS).map((s) => s.name));
  const hasValue = options.secretHasValue ?? (() => true);
  for (const ref of secretRefs(body['config'])) {
    if (!known.has(ref.name) || !hasValue(ref.name, envId)) throw refused('the secret has no value for this environment', ref.path);
  }
  if (!agent.online) return { ok: false, status: null, latencyMs: null, phases: { dns: null, tcp: null, tls: null, ttfb: null }, bodyPreview: null, assertions: [], error: 'agent_offline' };
  return null;
}

/** Stand-in for the missing API (tests, demo mode). */
export function createFakeCheckFormSource(options: FakeOptions = {}): FakeCheckForm {
  const calls: FakeCheckForm['calls'] = { tests: [], creates: [], updates: [], removes: [], latest: [] };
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
    async service(id) {
      await enter('service');
      if (options.services === undefined) return options.service ?? FAKE_SERVICE;
      const found = options.services.find((s) => s.id === id);
      if (found === undefined) throw gone();
      return found;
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
      // the refusals of the API (checks.controller runTestOf), before any outcome: a body outside the contract, an HTTP test without its
      // service (T-166)
      if (!testBodyIsValid(body) || !isObject(body)) throw new ApiError({ code: 'validation_failed', status: 400, message: 'invalid body' });
      if (body['kind'] === 'http' && body['service_id'] === undefined) throw new ApiError({ code: 'validation_failed', status: 400, message: 'an HTTP check is tested against the address of its service', field: 'body.service_id' });
      if (typeof body['run_from'] === 'string' && body['run_from'].startsWith('agent:')) {
        const answered = agentRefusal(body, body['run_from'], options);
        if (answered !== null) return answered;
      }
      if (options.outcome !== undefined) return options.outcome(body);
      // a heartbeat is passive: the API only says whether the schedule can fire
      if (body['kind'] === 'heartbeat') return { ok: true, status: null, latencyMs: null, phases: { dns: null, tcp: null, tls: null, ttfb: null }, bodyPreview: null, assertions: [{ name: 'schedule', ok: true }], error: null };
      if (JSON.stringify(body).includes('down')) return { ...passed(), ok: false, status: null, latencyMs: null, error: 'connection refused', assertions: [], bodyPreview: null };
      return passed();
    },
    async create(serviceId, body, key) {
      calls.creates.push({ serviceId, body, key });
      await enter('create');
      if (options.services !== undefined ? !options.services.some((s) => s.id === serviceId) : serviceId !== FAKE_SERVICE.id && options.service === undefined) throw gone();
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
    async remove(id) {
      calls.removes.push(id);
      await enter('remove');
      if (!saved.delete(id)) throw gone();
    },
  };
}

/** T-390: the services of the picker of `/checks/new` (default: FAKE_SERVICE). */
export const pickOf = (s: ServiceInfo): PickableService => ({ id: s.id, name: s.name, envIds: s.envs.map((e) => e.envId) });

export interface FakeServicePick extends ServicePickSource {
  /** How many times the list was read. */
  readonly reads: () => number;
}

export function createFakeServicePickSource(list: readonly PickableService[] = [pickOf(FAKE_SERVICE)], options: { delayMs?: number; fail?: () => Error | null } = {}): FakeServicePick {
  let reads = 0;
  return {
    reads: () => reads,
    async services() {
      reads += 1;
      if (options.delayMs !== undefined) await new Promise((r) => setTimeout(r, options.delayMs));
      const failure = options.fail?.() ?? null;
      if (failure !== null) throw failure;
      return list;
    },
  };
}
