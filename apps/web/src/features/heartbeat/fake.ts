import { HEARTBEAT_PING_PREFIX } from '@dozor/contracts/checks';
import { ApiError } from '../../app/public';
import type { HeartbeatCheck, HeartbeatPage, HeartbeatRun, HeartbeatSource, ScheduleInput } from './source';

export const SERVICE_ID = '5b1f6f3a-8d3e-4c63-9a52-0d3b6f1c2a11';
export const CHECK_ID = '6c2a7a4b-9e4f-4d74-8b63-1e4c7a2d3b22';

export interface FakeHeartbeat extends HeartbeatSource {
  readonly calls: string[];
  check: HeartbeatCheck;
  serviceEnvIds: string[];
}

export interface FakeHeartbeatOptions {
  check?: Partial<HeartbeatCheck>;
  runs?: readonly HeartbeatRun[];
  /** The ping token the reveal answers with. */
  token?: string;
  /** Called before every call (name of the call); returning an error makes the call fail with it. */
  fail?: (call: string) => Error | null;
  delayMs?: number;
  checks?: 'none';
  serviceEnvIds?: string[];
}

export function sampleRuns(now = Date.now()): HeartbeatRun[] {
  const day = 86_400_000;
  return [
    { time: new Date(now - day).toISOString(), ok: true, durationMs: 4200, error: null },
    { time: new Date(now - 2 * day).toISOString(), ok: true, durationMs: 4100, error: null },
    { time: new Date(now - 3 * day).toISOString(), ok: false, durationMs: null, error: 'exit code 1' },
  ];
}

/** Stand-in for the missing server (tests, the demo mode). */
export function createFakeHeartbeatSource(options: FakeHeartbeatOptions = {}): FakeHeartbeat {
  const calls: string[] = [];
  const token = options.token ?? 'k3f9a2c1SECRETtoken';
  const fake: FakeHeartbeat = {
    calls,
    serviceEnvIds: options.serviceEnvIds ?? ['e1'],
    check: { id: CHECK_ID, serviceId: SERVICE_ID, cron: '0 2 * * *', tz: 'Europe/Moscow', graceMin: 15, envIds: null, ...options.check },
    async load(): Promise<HeartbeatPage> {
      await enter('load');
      return { serviceName: 'billing-nightly', serviceEnvIds: fake.serviceEnvIds, checks: options.checks === 'none' ? [] : [{ ...fake.check }] };
    },
    async runs() {
      await enter('runs');
      return (options.runs ?? sampleRuns()).map((r) => ({ ...r }));
    },
    async revealPath() {
      await enter('revealPath');
      return `${HEARTBEAT_PING_PREFIX}${token}`;
    },
    async updateSchedule(_id: string, input: ScheduleInput) {
      await enter('updateSchedule');
      fake.check = { ...fake.check, cron: input.cron, tz: input.tz, graceMin: input.graceMin };
      return { ...fake.check };
    },
  };
  async function enter(call: string): Promise<void> {
    calls.push(call);
    if (options.delayMs !== undefined) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
    const failure = options.fail?.(call) ?? null;
    if (failure !== null) throw failure;
  }
  return fake;
}

export const notFound = (): ApiError => new ApiError({ code: 'not_found', status: 404, message: 'not found' });
