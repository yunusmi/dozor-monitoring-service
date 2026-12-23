import { ApiError } from '../../app/public';
import { HEARTBEAT_PING_PREFIX } from './contract';
import type { HeartbeatCheck, HeartbeatPage, HeartbeatRun, HeartbeatSource, ScheduleInput } from './source';

export const SERVICE_ID = '5b1f6f3a-8d3e-4c63-9a52-0d3b6f1c2a11';
export const CHECK_ID = '6c2a7a4b-9e4f-4d74-8b63-1e4c7a2d3b22';
/** The token of the sample check (the demo and tests that do not bring their own). */
export const SAMPLE_TOKEN = 'k3f9a2c1SECRETtoken';

/** What the receiver answers a signal it accepts (contract `HeartbeatAck`). */
export interface HeartbeatAck {
  readonly ok: true;
}

export interface FakeHeartbeat extends HeartbeatSource {
  readonly calls: string[];
  check: HeartbeatCheck;
  serviceEnvIds: string[];
  /**
   * The receiver of the API (`POST /api/v1/heartbeat/{token}[/start|/finish|/fail]`, heartbeat.controller.ts) for the demo and tests:
   * `{ok: true}` for a working token; anything else (another method, another path, an unknown or malformed token) is ONE uniform 404
   * `not_found`, so a caller cannot tell why. A ping and a finish add a good run, a fail a failed one, a start only opens a run.
   */
  receive(method: string, path: string, at?: number): Promise<HeartbeatAck>;
}

export interface FakeHeartbeatOptions {
  check?: Partial<HeartbeatCheck>;
  runs?: readonly HeartbeatRun[];
  /** The ping token of the check (each check has its own; default SAMPLE_TOKEN). */
  token?: string;
  /** Called before every call (name of the call); returning an error makes the call fail with it. */
  fail?: (call: string) => Error | null;
  delayMs?: number;
  checks?: 'none';
  serviceEnvIds?: string[];
  /** `managed_by` of the service (default null: managed by hand). */
  managedBy?: string | null;
}

export function sampleRuns(now = Date.now()): HeartbeatRun[] {
  const day = 86_400_000;
  return [
    { time: new Date(now - day).toISOString(), ok: true, durationMs: 4200, error: null },
    { time: new Date(now - 2 * day).toISOString(), ok: true, durationMs: 4100, error: null },
    { time: new Date(now - 3 * day).toISOString(), ok: false, durationMs: null, error: 'exit code 1' },
  ];
}

export const notFound = (): ApiError => new ApiError({ code: 'not_found', status: 404, message: 'not found' });
/** The one answer of the receiver to everything that is not a working signal (the API's `unknownToken`). */
const noSuchHeartbeat = (): ApiError => new ApiError({ code: 'not_found', status: 404, message: 'no such heartbeat' });

/** The token rule of the contract (`HeartbeatToken`): 1-128 of letters, digits, `_` and `-`. */
const TOKEN = /^[A-Za-z0-9_-]{1,128}$/;
const SIGNALS = ['', '/start', '/finish', '/fail'] as const;
type Signal = (typeof SIGNALS)[number];
/** Runs the fake keeps (newest first). */
const MAX_KEPT_RUNS = 100;

/** Stand-in for the missing server (tests, the demo mode). */
export function createFakeHeartbeatSource(options: FakeHeartbeatOptions = {}): FakeHeartbeat {
  const calls: string[] = [];
  const runs: HeartbeatRun[] = (options.runs ?? sampleRuns()).map((r) => ({ ...r }));
  // the ping token of each heartbeat check this fake serves, by check id (the API keeps it per check; T-074, T-209)
  const tokens = new Map<string, string>();
  const started = new Map<string, number>();
  const fake: FakeHeartbeat = {
    calls,
    serviceEnvIds: options.serviceEnvIds ?? ['e1'],
    check: { id: CHECK_ID, serviceId: SERVICE_ID, cron: '0 2 * * *', tz: 'Europe/Moscow', graceMin: 15, envIds: null, ...options.check },
    async load(): Promise<HeartbeatPage> {
      await enter('load');
      return { serviceName: 'billing-nightly', serviceEnvIds: fake.serviceEnvIds, managedBy: options.managedBy ?? null, checks: served() };
    },
    async runs() {
      await enter('runs');
      return runs.map((r) => ({ ...r }));
    },
    async revealPath(checkId: string) {
      await enter('revealPath');
      // a check this fake does not serve as a heartbeat (unknown, or another kind) is 404, as GET /checks/{id}/heartbeat-url is
      const token = tokens.get(checkId);
      if (token === undefined || !served().some((c) => c.id === checkId)) throw notFound();
      return `${HEARTBEAT_PING_PREFIX}${token}`;
    },
    async updateSchedule(_id: string, input: ScheduleInput) {
      await enter('updateSchedule');
      fake.check = { ...fake.check, cron: input.cron, tz: input.tz, graceMin: input.graceMin };
      return { ...fake.check };
    },
    async receive(method: string, path: string, at = Date.now()): Promise<HeartbeatAck> {
      await enter('receive');
      if (method.toUpperCase() !== 'POST' || !path.startsWith(HEARTBEAT_PING_PREFIX)) throw noSuchHeartbeat();
      const rest = path.slice(HEARTBEAT_PING_PREFIX.length);
      const slash = rest.indexOf('/');
      const token = slash < 0 ? rest : rest.slice(0, slash);
      const signal = slash < 0 ? '' : rest.slice(slash);
      if (!TOKEN.test(token) || !(SIGNALS as readonly string[]).includes(signal)) throw noSuchHeartbeat();
      const checkId = [...tokens.entries()].find(([id, t]) => t === token && served().some((c) => c.id === id))?.[0];
      if (checkId === undefined) throw noSuchHeartbeat();
      record(checkId, signal as Signal, at);
      return { ok: true };
    },
  };
  tokens.set(fake.check.id, options.token ?? SAMPLE_TOKEN);

  function served(): HeartbeatCheck[] {
    return options.checks === 'none' ? [] : [{ ...fake.check }];
  }
  function record(checkId: string, signal: Signal, at: number): void {
    const time = new Date(at).toISOString();
    if (signal === '/start') {
      started.set(checkId, at);
      return;
    }
    const from = started.get(checkId);
    started.delete(checkId);
    const durationMs = signal === '/finish' && from !== undefined && at >= from ? at - from : null;
    // newest first, as the results of the check are read
    runs.unshift(signal === '/fail' ? { time, ok: false, durationMs, error: 'fail' } : { time, ok: true, durationMs, error: null });
    // a demo left open must not grow without end
    if (runs.length > MAX_KEPT_RUNS) runs.length = MAX_KEPT_RUNS;
  }
  async function enter(call: string): Promise<void> {
    calls.push(call);
    if (options.delayMs !== undefined) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
    const failure = options.fail?.(call) ?? null;
    if (failure !== null) throw failure;
  }
  return fake;
}
