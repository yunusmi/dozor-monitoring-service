import type { CreatedAgentInfo, DiscoveredEntry, ProbeAnswer } from './contract';
import type { OnboardingSource } from './source';

export interface FakeOnboarding extends OnboardingSource {
  readonly calls: string[];
  /** The Idempotency-Key of every create attempt, failed ones too, in order. */
  readonly keys: string[];
  /** The body of every create attempt, in order. */
  readonly bodies: unknown[];
  /** Makes the agent online from the next poll on. */
  connect(): void;
}

export interface FakeOnboardingOptions {
  /** Hosts that do not answer (everything else answers in 40 ms). */
  down?: readonly string[];
  /** The http answer of the http probe of a saved service, by path (default: 200 in 90 ms; null status = no answer). */
  http?: Readonly<Record<string, { readonly status: number | null; readonly latencyMs: number | null }>>;
  /** Present: the source has the discovery endpoint and answers these items. Absent: like the HTTP source, no discovery. */
  discovered?: readonly DiscoveredEntry[];
  /** Called before every call (name of the call); returning an error makes the call fail with it. */
  fail?: (call: string) => Error | null;
}

const AGENT_ID = '00000000-0000-4000-8000-0000000000a1';

export function createFakeOnboardingSource(options: FakeOnboardingOptions = {}): FakeOnboarding {
  const calls: string[] = [];
  const keys: string[] = [];
  const bodies: unknown[] = [];
  let online = false;
  let serial = 0;
  const found = options.discovered;
  const gate = (call: string): void => {
    calls.push(call);
    const error = options.fail?.(call) ?? null;
    if (error !== null) throw error;
  };
  const id = (): string => `00000000-0000-4000-8000-${String(1000 + (serial += 1)).padStart(12, '0')}`;
  return {
    calls,
    keys,
    bodies,
    connect: () => {
      online = true;
    },
    createCompany(body, key) {
      keys.push(key);
      bodies.push(body);
      gate('createCompany');
      return Promise.resolve({ id: id() });
    },
    probe(body): Promise<ProbeAnswer> {
      if (body.kind === 'http') {
        gate(`probeHttp ${body.service_id} ${body.config.path}`);
        const answer = options.http?.[body.config.path] ?? { status: 200, latencyMs: 90 };
        return Promise.resolve({ ok: answer.status !== null && answer.status >= 200 && answer.status < 300, status: answer.status, latencyMs: answer.latencyMs });
      }
      gate(`probe ${body.config.host}:${body.config.port}`);
      const down = options.down?.includes(body.config.host) === true;
      return Promise.resolve({ ok: !down, status: null, latencyMs: down ? null : 40 });
    },
    createService(body, key) {
      keys.push(key);
      bodies.push(body);
      gate(`createService ${body.name}`);
      return Promise.resolve({ id: id() });
    },
    createCheck(serviceId, body, key) {
      keys.push(key);
      bodies.push(body);
      gate(`createCheck ${serviceId} ${body.config.path}`);
      return Promise.resolve();
    },
    createAgent(body, key): Promise<CreatedAgentInfo> {
      keys.push(key);
      bodies.push(body);
      gate(`createAgent ${body.name}`);
      return Promise.resolve({
        id: AGENT_ID,
        name: body.name,
        token: 'dz_agent_fake',
        install: { docker: `docker run -d dozor/agent --name ${body.name}`, helm: `helm install dozor-agent --set name=${body.name}`, binary: `dozor-agent --name ${body.name}` },
      });
    },
    onlineAgents() {
      gate('onlineAgents');
      return Promise.resolve(new Set(online ? [AGENT_ID] : []));
    },
    ...(found === undefined
      ? {}
      : {
          discovered: (agentId: string): Promise<readonly DiscoveredEntry[]> => {
            gate(`discovered ${agentId}`);
            return Promise.resolve(found);
          },
        }),
  };
}

