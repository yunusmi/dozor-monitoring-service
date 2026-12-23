import { toClient } from '@dozor/contracts/common';
import { HEARTBEAT_PING_PREFIX, HeartbeatConfig, HeartbeatUrlResponse, RawResultPoint } from '@dozor/contracts/checks';
import { Service } from '@dozor/contracts/services';
import type { useApi } from '../../app/public';

/**
 * X5 (heartbeat for cron jobs) reads and changes data through this interface. The HTTP source is typed by the `checks` and `services`
 * schemas of packages/contracts. The fake source of fake.ts serves tests and the demo mode.
 *
 * What the contract has:
 *   GET   /services/{id}                 -> Service                       the name, environments and `managed_by` of the service
 *   GET   /services/{id}/checks          -> Check[]                       a heartbeat is a check of kind `heartbeat`
 *                                                                          {config: {cron, tz, grace_min}}: never the token (T-209)
 *   PATCH /checks/{id} {kind:'heartbeat', config:{cron, tz, grace_min}}   -> Check   engineer; the config is replaced as a whole
 *   GET   /checks/{id}/results           -> raw points {time, ok, latency_ms, error}   the last runs
 *   GET   /checks/{id}/heartbeat-url     -> {token, path}                 who may change the check (checks.manage), people only;
 *                                                                          every call is an audit entry, the answer is not cached
 *
 * THE PING TOKEN IS A SECRET (Q-42): the URL of a ping lets anybody mark the job alive. No read of a check carries it; the screen asks
 * the reveal route only on a click (`revealPath`), keeps the path in the state of the component that shows it, and masks it again after
 * a time. The path is never put into a query, a cache or storage. A new heartbeat gets its URL here too: the answer of its creation
 * has no token.
 *
 * CONTRACT GAPS (ASSUMED, one place to change when the backend decides):
 *   1. The path of a ping: API.md has /api/v1/heartbeat/{token} (contract `heartbeat.ping`), BUSINESS_LOGIC and the mockup X5
 *      say /hb/{token} (Q-05 is open). The server names the path; the origin is the one of the page (same origin as the API).
 *   2. There is no state of the heartbeat (ok, late, missed, failed, running) in a check and no "next expected signal": the screen
 *      shows the last runs from the results and the schedule as it is. The evaluation of core `evaluateHeartbeat` needs events and
 *      a DST policy (Q-35 is open), neither of which the web has.
 *   3. A result of a heartbeat is a raw point; `latency_ms` is the duration of a run that sent /start and /finish, otherwise null.
 */
export const RUNS_SHOWN = 20;

export interface HeartbeatCheck {
  readonly id: string;
  readonly serviceId: string;
  readonly cron: string;
  readonly tz: string;
  readonly graceMin: number;
  readonly envIds: readonly string[] | null;
}
export interface HeartbeatPage {
  readonly serviceName: string;
  /** The environments the service is in: a check without `env_ids` of its own lives in all of them. */
  readonly serviceEnvIds: readonly string[];
  /** `managed_by` of the service (Q-124, T-418): a check has no mark of its own, it counts as managed when its service is. */
  readonly managedBy: string | null;
  readonly checks: readonly HeartbeatCheck[];
}
export interface HeartbeatRun {
  readonly time: string;
  readonly ok: boolean;
  readonly durationMs: number | null;
  readonly error: string | null;
}
export interface ScheduleInput {
  readonly cron: string;
  readonly tz: string;
  readonly graceMin: number;
}

/** A PATCH replaces the config as a whole, so repeating it after an unknown outcome is harmless: no idempotency key. */
export interface HeartbeatSource {
  load(serviceId: string, signal: AbortSignal): Promise<HeartbeatPage>;
  runs(checkId: string, signal: AbortSignal): Promise<readonly HeartbeatRun[]>;
  /** The ping path of the check (`/api/v1/heartbeat/<token>`), from the audited reveal. Never cached by the screens. */
  revealPath(checkId: string): Promise<string>;
  updateSchedule(checkId: string, input: ScheduleInput): Promise<HeartbeatCheck>;
}

const CONFIG = toClient(HeartbeatConfig('res'));
const POINT = toClient(RawResultPoint);
const SERVICE = toClient(Service);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const str = (v: unknown): string => {
  if (typeof v !== 'string' || v === '') throw new TypeError('check: a field is not a string');
  return v;
};

/** A row of the list of checks of a service. Only a heartbeat is read in full (an unknown kind is skipped, never a crash). */
function readRow(row: unknown): HeartbeatCheck | null {
  if (!isRecord(row) || row['kind'] !== 'heartbeat') return null;
  // only the known fields are taken: a stray `token` of an older server is dropped here, so nothing downstream can cache it
  const config = CONFIG.parse(row['config']);
  const envs = row['env_ids'];
  if (envs !== null && !(Array.isArray(envs) && envs.every((e) => typeof e === 'string'))) throw new TypeError('check: env_ids is not a list');
  return { id: str(row['id']), serviceId: str(row['service_id']), cron: config.cron, tz: config.tz, graceMin: config.grace_min, envIds: envs === null ? null : [...envs] };
}

function rowsOf(raw: unknown): readonly unknown[] {
  const list = isRecord(raw) && 'items' in raw ? raw['items'] : raw;
  if (!Array.isArray(list)) throw new TypeError('checks: the answer is not a list');
  return list;
}

export function parseChecks(raw: unknown): HeartbeatCheck[] {
  return rowsOf(raw).flatMap((row) => {
    const found = readRow(row);
    return found === null ? [] : [found];
  });
}

const REVEAL = toClient(HeartbeatUrlResponse);
const TOKEN_CHARS = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * The answer of the reveal: the ping path, only when it is the contract's prefix followed by exactly the token (letters, digits, `_`,
 * `-`): anything else could put another address or shell syntax into the command the user copies. The error names no value.
 */
export function parseRevealPath(raw: unknown): string {
  const answer = REVEAL.parse(raw);
  const token = answer.token;
  if (!TOKEN_CHARS.test(token) || answer.path !== `${HEARTBEAT_PING_PREFIX}${token}`) throw new TypeError('heartbeat-url: the answer is not a ping path');
  return answer.path;
}

export function parseRuns(raw: unknown): HeartbeatRun[] {
  if (!isRecord(raw) || !Array.isArray(raw['points'])) throw new TypeError('results: no points');
  return raw['points'].flatMap((point: unknown) => {
    // an aggregated point (no `ok`) is not a run
    if (!isRecord(point) || !('ok' in point)) return [];
    const p = POINT.parse(point);
    return [{ time: p.time, ok: p.ok, durationMs: p.latency_ms, error: p.error }];
  });
}

/** The full URL of a ping, the path of the reveal on the page origin (the API has the same origin). */
export function pingUrl(origin: string, path: string): string {
  return `${origin}${path}`;
}

/** The same URL with the token replaced by dots: it tells where to put the secret, never what it is. */
export function maskedPingUrl(origin: string): string {
  return `${origin}${HEARTBEAT_PING_PREFIX}${'•'.repeat(8)}`;
}

/**
 * The command for the end of the job. A ping is a POST (the receiver takes no GET) without a body: `-d` is not needed and would only
 * make curl send a form. The URL is always single-quoted, so whatever it holds stays one word of the shell.
 */
export function pingCommand(url: string): string {
  return `curl -fsS -m 10 -X POST '${url.replaceAll("'", `'\\''`)}'`;
}

export function createHttpHeartbeatSource(api: ReturnType<typeof useApi>): HeartbeatSource {
  const id = (value: string): string => encodeURIComponent(value);
  return {
    async load(serviceId, signal) {
      const [service, checks] = await Promise.all([
        api.request({ path: `/services/${id(serviceId)}`, signal, parse: (raw) => SERVICE.parse(raw) }),
        api.request({ path: `/services/${id(serviceId)}/checks`, signal, parse: parseChecks }),
      ]);
      return { serviceName: service.name, serviceEnvIds: service.envs.map((e) => e.env_id), managedBy: service.managed_by, checks };
    },
    runs: (checkId, signal) => api.request({ path: `/checks/${id(checkId)}/results`, query: { limit: RUNS_SHOWN }, signal, parse: parseRuns }),
    revealPath: (checkId) => api.request({ path: `/checks/${id(checkId)}/heartbeat-url`, parse: parseRevealPath }),
    updateSchedule: (checkId, input) =>
      api.request({
        method: 'PATCH',
        path: `/checks/${id(checkId)}`,
        body: { kind: 'heartbeat', config: { cron: input.cron, tz: input.tz, grace_min: input.graceMin } },
        parse: (raw) => {
          const found = readRow(raw);
          if (found === null) throw new TypeError('the answer is not a heartbeat check');
          return found;
        },
      }),
  };
}
