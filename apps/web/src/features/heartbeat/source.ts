import { toClient } from '@dozor/contracts/common';
import { HeartbeatConfig, RawResultPoint } from '@dozor/contracts/checks';
import { Service } from '@dozor/contracts/services';
import type { useApi } from '../../app/public';

/**
 * X5 (heartbeat for cron jobs) reads and changes data through this interface. The HTTP source is typed by the `checks` and `services`
 * schemas of packages/contracts. The fake source of fake.ts serves tests and the demo mode.
 *
 * What the contract has:
 *   GET   /services/{id}                 -> Service                       the name of the service
 *   GET   /services/{id}/checks          -> Check[]                       a heartbeat is a check of kind `heartbeat`; there is no
 *                                                                          GET of a single check, so the token is read from this list
 *                                                                          {config: {cron, tz, grace_min, token?}}
 *   PATCH /checks/{id} {kind:'heartbeat', config:{cron, tz, grace_min}}   -> Check   engineer; the config is replaced as a whole
 *   GET   /checks/{id}/results           -> raw points {time, ok, latency_ms, error}   the last runs
 *
 * THE PING TOKEN IS A SECRET (Q-42): the URL of a ping lets anybody mark the job alive. The answer carries `config.token` only for
 * roles that may see the URL. Here it is cut off the check before anything is cached (`toHeartbeat`): the list only knows
 * `hasToken`. The URL is built on demand (`revealPingUrl`), lives in the state of the component that shows it, and is masked again
 * after a time. Creating the heartbeat check (the one answer to show the URL right away) belongs to the check form of the services screen.
 *
 * CONTRACT GAPS (ASSUMED, one place to change when the backend decides):
 *   1. The path of a ping: API.md has /api/v1/heartbeat/{token} (contract `heartbeat.ping`), BUSINESS_LOGIC and the mockup X5
 *      say /hb/{token} (Q-05 is open). PING_PATH is the contract's; the origin is the one of the page (same origin as the API).
 *   2. There is no state of the heartbeat (ok, late, missed, failed, running) in a check and no "next expected signal": the screen
 *      shows the last runs from the results and the schedule as it is. The evaluation of core `evaluateHeartbeat` needs events and
 *      a DST policy (Q-35 is open), neither of which the web has.
 *   3. A result of a heartbeat is a raw point; `latency_ms` is the duration of a run that sent /start and /finish, otherwise null.
 */
export const PING_PATH = '/api/v1/heartbeat';
export const RUNS_SHOWN = 20;

export interface HeartbeatCheck {
  readonly id: string;
  readonly serviceId: string;
  readonly cron: string;
  readonly tz: string;
  readonly graceMin: number;
  readonly envIds: readonly string[] | null;
  /** Whether the answer carried the ping token (the role may see the URL). The token itself is not kept. */
  readonly hasToken: boolean;
}
export interface HeartbeatPage {
  readonly serviceName: string;
  /** The environments the service is in: a check without `env_ids` of its own lives in all of them. */
  readonly serviceEnvIds: readonly string[];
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
  /** The ping token of the check, or null when the role may not see it. Never cached by the screens. */
  revealToken(serviceId: string, checkId: string): Promise<string | null>;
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
function readRow(row: unknown): { readonly check: HeartbeatCheck; readonly token: string | null } | null {
  if (!isRecord(row) || row['kind'] !== 'heartbeat') return null;
  const config = CONFIG.parse(row['config']);
  const envs = row['env_ids'];
  if (envs !== null && !(Array.isArray(envs) && envs.every((e) => typeof e === 'string'))) throw new TypeError('check: env_ids is not a list');
  // CONFIG has validated `token` (the contract's HeartbeatToken) when it is there; it is read from the raw config
  const rawToken = isRecord(row['config']) ? row['config']['token'] : undefined;
  const token = typeof rawToken === 'string' && rawToken !== '' ? rawToken : null;
  // the token is cut off HERE: nothing downstream of this function can cache it
  return {
    check: { id: str(row['id']), serviceId: str(row['service_id']), cron: config.cron, tz: config.tz, graceMin: config.grace_min, envIds: envs === null ? null : [...envs], hasToken: token !== null },
    token,
  };
}

function rowsOf(raw: unknown): readonly unknown[] {
  const list = isRecord(raw) && 'items' in raw ? raw['items'] : raw;
  if (!Array.isArray(list)) throw new TypeError('checks: the answer is not a list');
  return list;
}

export function parseChecks(raw: unknown): HeartbeatCheck[] {
  return rowsOf(raw).flatMap((row) => {
    const found = readRow(row);
    return found === null ? [] : [found.check];
  });
}

/** The token of one heartbeat check out of the list of the checks of its service (there is no GET of a single check). */
export function tokenOf(raw: unknown, checkId: string): string | null {
  for (const row of rowsOf(raw)) {
    const found = readRow(row);
    if (found !== null && found.check.id === checkId) return found.token;
  }
  return null;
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

/** The full URL of a ping for a token, built from the page origin. */
export function pingUrl(origin: string, token: string): string {
  return `${origin}${PING_PATH}/${encodeURIComponent(token)}`;
}

/** The same URL with the token replaced by dots: it tells where to put the secret, never what it is. */
export function maskedPingUrl(origin: string): string {
  return `${origin}${PING_PATH}/${'•'.repeat(8)}`;
}

export function createHttpHeartbeatSource(api: ReturnType<typeof useApi>): HeartbeatSource {
  const id = (value: string): string => encodeURIComponent(value);
  return {
    async load(serviceId, signal) {
      const [service, checks] = await Promise.all([
        api.request({ path: `/services/${id(serviceId)}`, signal, parse: (raw) => SERVICE.parse(raw) }),
        api.request({ path: `/services/${id(serviceId)}/checks`, signal, parse: parseChecks }),
      ]);
      return { serviceName: service.name, serviceEnvIds: service.envs.map((e) => e.env_id), checks };
    },
    runs: (checkId, signal) => api.request({ path: `/checks/${id(checkId)}/results`, query: { limit: RUNS_SHOWN }, signal, parse: parseRuns }),
    revealToken: (serviceId, checkId) => api.request({ path: `/services/${id(serviceId)}/checks`, parse: (raw) => tokenOf(raw, checkId) }),
    updateSchedule: (checkId, input) =>
      api.request({
        method: 'PATCH',
        path: `/checks/${id(checkId)}`,
        body: { kind: 'heartbeat', config: { cron: input.cron, tz: input.tz, grace_min: input.graceMin } },
        parse: (raw) => {
          const found = readRow(raw);
          if (found === null) throw new TypeError('the answer is not a heartbeat check');
          return found.check;
        },
      }),
  };
}
