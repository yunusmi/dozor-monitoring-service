import { ApiError } from '../../app/public';
import type { AgentInfo, CreateBody, SecretInfo, ServiceInfo, TestOutcome } from './contract';
import type { CheckFormSource } from './source';

export type FakeCall = 'service' | 'agents' | 'secrets' | 'test' | 'create';

export interface FakeOptions {
  delayMs?: number;
  /** Called before every call; return an Error to fail it. */
  fail?: (call: FakeCall) => Error | null;
  /** Decides a test run; default: passes (a host that contains `down` does not). */
  outcome?: (body: unknown) => TestOutcome;
  service?: ServiceInfo;
  agents?: readonly AgentInfo[];
  secrets?: readonly SecretInfo[];
}

export interface FakeCheckForm extends CheckFormSource {
  readonly calls: {
    readonly tests: unknown[];
    readonly creates: { serviceId: string; body: CreateBody; key: string }[];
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
  const calls: FakeCheckForm['calls'] = { tests: [], creates: [] };
  const enter = async (call: FakeCall): Promise<void> => {
    if (options.delayMs !== undefined) await new Promise((r) => setTimeout(r, options.delayMs));
    const failure = options.fail?.(call) ?? null;
    if (failure !== null) throw failure;
  };
  let next = 1;
  return {
    calls,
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
  };
}
