import { ApiError } from '../../app/public';
import type { CreatedAgentInfo, DiscoveredEntry, Discoveries, ProbeAnswer } from './contract';
import type { OnboardingSource } from './source';

export interface FakeOnboarding extends OnboardingSource {
  readonly calls: string[];
  /** Probes refused with 429 because another one was running (`oneProbeAtATime`). */
  readonly refused: string[];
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
  /** What the agent found (default: nothing). */
  discovered?: readonly DiscoveredEntry[];
  /** How many reads of the discoveries answer "nothing reported yet" before the list (default 0; Infinity: the agent never reports). */
  reportedAfter?: number;
  /** Like the API: a probe while another one runs is refused with 429 `rate_limited` (every probe then takes a few ms). */
  oneProbeAtATime?: boolean;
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
  const found = options.discovered ?? [];
  let reads = 0;
  const refused: string[] = [];
  let probing = false;
  const gate = (call: string): void => {
    calls.push(call);
    const error = options.fail?.(call) ?? null;
    if (error !== null) throw error;
  };
  const id = (): string => `00000000-0000-4000-8000-${String(1000 + (serial += 1)).padStart(12, '0')}`;
  return {
    calls,
    refused,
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
    async probe(body): Promise<ProbeAnswer> {
      if (options.oneProbeAtATime === true) {
        if (probing) {
          refused.push(body.kind === 'http' ? `probeHttp ${body.config.path}` : `probe ${body.config.host}`);
          throw new ApiError({ code: 'rate_limited', status: 429, message: 'a test of yours is running, try again when it ends' });
        }
        probing = true;
        try {
          await new Promise((r) => setTimeout(r, 5));
        } finally {
          probing = false;
        }
      }
      if (body.kind === 'http') {
        gate(`probeHttp ${body.service_id} ${body.config.path}`);
        const answer = options.http?.[body.config.path] ?? { status: 200, latencyMs: 90 };
        return { ok: answer.status !== null && answer.status >= 200 && answer.status < 300, status: answer.status, latencyMs: answer.latencyMs };
      }
      gate(`probe ${body.config.host}:${body.config.port}`);
      const down = options.down?.includes(body.config.host) === true;
      return { ok: !down, status: null, latencyMs: down ? null : 40 };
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
      gate(body.kind === 'http' ? `createCheck ${serviceId} ${body.config.path}` : `createCheck ${serviceId} tcp ${body.config.host}:${String(body.config.port)} ${body.run_from.join(",")}`);
      return Promise.resolve();
    },
    createAgent(body, key): Promise<CreatedAgentInfo> {
      keys.push(key);
      bodies.push(body);
      gate(`createAgent ${body.name}`);
      return Promise.resolve({
        id: AGENT_ID,
        name: body.name,
        envIds: [...body.env_ids],
        token: 'dz_agent_fake',
        install: body.discovery === undefined
          ? { docker: `docker run -d dozor/agent --name ${body.name}`, helm: `helm install dozor-agent --set name=${body.name}`, binary: `dozor-agent --name ${body.name}` }
          : {
              docker: `docker run -d -e DOZOR_DISCOVERY=consent -e DOZOR_DISCOVERY_CIDRS=${body.discovery.cidrs.join(',')} dozor/agent --name ${body.name}`,
              helm: `helm install dozor-agent --set discovery.consent=true --set name=${body.name}`,
              binary: `DOZOR_DISCOVERY=consent dozor-agent --name ${body.name}`,
            },
      });
    },
    onlineAgents() {
      gate('onlineAgents');
      return Promise.resolve(new Set(online ? [AGENT_ID] : []));
    },
    discovered(agentId): Promise<Discoveries> {
      gate(`discovered ${agentId}`);
      reads += 1;
      return Promise.resolve(reads <= (options.reportedAfter ?? 0) ? { reportedAt: null, items: [] } : { reportedAt: '2026-12-21T10:00:00.000Z', items: found });
    },
  };
}

