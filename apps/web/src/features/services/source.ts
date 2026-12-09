import type { useApi } from '../../app/public';
import {
  parseChecks,
  parseProbe,
  parseService,
  parseServicePage,
  type CheckRecord,
  type CreateRequest,
  type ProbeAnswer,
  type ProbeRequest,
  type ServiceRecord,
  type UpdateRequest,
} from './contract';

/**
 * The contract (packages/contracts: services, checks, common) has: `GET/POST /services`, `GET/PATCH /services/{id}`, `GET /services/{id}/checks`
 * and `POST /checks/test`. ASSUMED, not in the contract, one place to change when the backend decides:
 *
 *   1. `GET /services` rows may carry `summary: {state, checks}`: `state` is the rolled-up ServiceState of the service in the requested
 *      `env` ("ok", "warning", "critical", "no_data", "maintenance"), `checks` an integer. A missing or malformed summary is shown as
 *      "no data" with a dim dot, never as healthy and never as zero.
 *   2. `GET /services?env=<id>` returns only the services that have an entry for that environment; the screen also drops a row that has
 *      none (fails closed). A service with `enabled: false` in the environment is shown, quietly marked "switched off".
 *   3. `GET /services/{id}/checks?env=<id>` rows may carry `stats: {p95_ms, recent[]}` (the last results, oldest first, each "up" or
 *      "down", at most 48) for the mini strip and p95 of S3. A missing `stats` is shown as "no data", never as up.
 *   4. An SSL check row may carry `cert: {issuer, expires_at}` (the certificate last seen by the check) for K4. The days left are
 *      computed in the browser from `expires_at`. A missing `cert` is "no reading yet", never "valid".
 *   5. `GET /services/{id}/history?env=<id>` -> `{uptime_90d, days[{date, state, uptime}], incidents[{id, title, started_at, duration_s, kind}]}`
 *      for K6: `date` is a UTC calendar day `YYYY-MM-DD` (uptime_daily is UTC, Q-62), each date at most once; `state` is "up", "degraded", "down" or "none" (no data), at most 90 days kept (the newest), a missing day is drawn as "no data"; `kind` is "incident", "degradation" or
 *      "maintenance". `uptime_90d` is a percentage or null.
 *   6. A service that exists in an environment has an entry in `envs`; an environment without an entry means "not used there". The wizard
 *      sends an entry only for an environment whose address was typed (types without an address: every chosen environment with
 *      `base_url: null`). A name that is taken answers 409 `conflict` with `field` = "name".
 *   7. The live address check of the wizard is `POST /checks/test` with `{kind: "tcp", config: {host, port}, env_id, run_from: "fra"}`: a
 *      reachability probe of host and port from a cloud location. It needs no saved service. A private address is not reachable from the
 *      cloud: the answer is a warning ("may need an agent"), never a block.
 *   8. Changing a service needs the role engineer AND every environment of the service in the member's own scope (Q-51 item 6); the server
 *      decides again.
 *
 * A POST (create) takes the Idempotency-Key of the user ACTION (useActionKey); PATCH is idempotent by nature; the probe is a read-like POST
 * that gets a fresh key per call.
 */
export type ServiceStateValue = string;

export interface ServiceSummary {
  readonly state: ServiceStateValue;
  readonly checks: number;
}

export interface ServiceRow extends ServiceRecord {
  /** null: the server did not say. */
  readonly summary: ServiceSummary | null;
}

export interface CheckStats {
  readonly p95Ms: number | null;
  /** Oldest first; only "up" and "down". */
  readonly recent: readonly ('up' | 'down')[];
}

export interface CertReading {
  readonly issuer: string | null;
  readonly expiresAt: string;
}

export interface CheckRow extends CheckRecord {
  readonly stats: CheckStats | null;
  readonly cert: CertReading | null;
}

export type HistoryState = 'up' | 'degraded' | 'down' | 'none';

export interface HistoryDay {
  readonly date: string;
  readonly state: HistoryState;
  readonly uptime: number | null;
}

export interface HistoryEvent {
  readonly id: string;
  readonly title: string;
  readonly startedAt: string;
  readonly durationS: number | null;
  readonly kind: 'incident' | 'degradation' | 'maintenance';
}

export interface HistoryRecord {
  readonly uptime90d: number | null;
  readonly days: readonly HistoryDay[];
  readonly incidents: readonly HistoryEvent[];
}

export interface ServicesSource {
  /** The services visible to the member; `envId` narrows them to one environment. */
  list(envId: string | null, signal: AbortSignal): Promise<readonly ServiceRow[]>;
  get(id: string, signal: AbortSignal): Promise<ServiceRow>;
  checks(serviceId: string, envId: string | null, signal: AbortSignal): Promise<readonly CheckRow[]>;
  history(serviceId: string, envId: string | null, signal: AbortSignal): Promise<HistoryRecord>;
  create(request: CreateRequest, idempotencyKey: string): Promise<ServiceRecord>;
  update(id: string, request: UpdateRequest): Promise<ServiceRecord>;
  /** Live reachability of an address. Rejects on a transport problem; a refused connection is an ANSWER with `ok: false`. */
  probe(request: ProbeRequest, signal: AbortSignal): Promise<ProbeAnswer>;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const count = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null);

function readSummary(raw: unknown): ServiceSummary | null {
  if (!isRecord(raw)) return null;
  const checks = count(raw['checks']);
  const state = raw['state'];
  return checks === null || typeof state !== 'string' ? null : { state, checks };
}

const MAX_RECENT = 48;

/** `stats` of a check row (assumption 3); also read by G1 (features/checks). */
export function readStats(raw: unknown): CheckStats | null {
  if (!isRecord(raw) || !Array.isArray(raw['recent'])) return null;
  const recent: ('up' | 'down')[] = [];
  const items: unknown[] = raw['recent'];
  for (const x of items.slice(-MAX_RECENT)) {
    if (x !== 'up' && x !== 'down') return null;
    recent.push(x);
  }
  const p95 = raw['p95_ms'];
  return { p95Ms: typeof p95 === 'number' && Number.isFinite(p95) && p95 >= 0 ? p95 : null, recent };
}

/** `cert` of an SSL check row (assumption 4); also read by G1 (features/checks). */
export function readCert(raw: unknown): CertReading | null {
  if (!isRecord(raw)) return null;
  const expires = raw['expires_at'];
  if (typeof expires !== 'string' || Number.isNaN(Date.parse(expires))) return null;
  const issuer = raw['issuer'];
  return { issuer: typeof issuer === 'string' && issuer !== '' ? issuer : null, expiresAt: expires };
}

/** A page that is not a page of services is an error (shown with a retry); a row that does not match the contract is an error too: a half list would hide a service. */
export function parseServiceRows(raw: unknown): { rows: ServiceRow[]; next: string | null } {
  const page = parseServicePage(raw);
  if (page === null) throw new TypeError('services: the answer does not match the contract');
  const rawItems = isRecord(raw) && Array.isArray(raw['items']) ? (raw['items'] as unknown[]) : [];
  const rows = page.items.map((svc, i) => ({ ...svc, summary: readSummary(isRecord(rawItems[i]) ? rawItems[i]['summary'] : undefined) }));
  return { rows, next: page.next_cursor };
}

function parseOneRow(raw: unknown): ServiceRow {
  const svc = parseService(raw);
  if (svc === null) throw new TypeError('services: the answer does not match the contract');
  return { ...svc, summary: readSummary(isRecord(raw) ? raw['summary'] : undefined) };
}

function parseOneService(raw: unknown): ServiceRecord {
  const svc = parseService(raw);
  if (svc === null) throw new TypeError('services: the answer does not match the contract');
  return svc;
}

export function parseCheckRows(raw: unknown): CheckRow[] {
  const records = parseChecks(raw);
  const rawRows = Array.isArray(raw) ? (raw as unknown[]) : [];
  return records.map((rec, i) => {
    const row = rawRows[i];
    return { ...rec, stats: readStats(isRecord(row) ? row['stats'] : undefined), cert: readCert(isRecord(row) ? row['cert'] : undefined) };
  });
}

/** The window of K6 is the one of `uptime_90d`: the newest 90 days. */
const MAX_HISTORY_DAYS = 90;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** `YYYY-MM-DD` that is a real calendar date. */
function isCalendarDate(v: string): boolean {
  if (!DATE_ONLY.test(v)) return false;
  const t = Date.parse(`${v}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === v;
}
const STATES: readonly string[] = ['up', 'degraded', 'down', 'none'];
const KINDS: readonly string[] = ['incident', 'degradation', 'maintenance'];

export function parseHistory(raw: unknown): HistoryRecord {
  if (!isRecord(raw) || !Array.isArray(raw['days']) || !Array.isArray(raw['incidents'])) throw new TypeError('history: the answer is not readable');
  const days: HistoryDay[] = (raw['days'] as unknown[]).map((d) => {
    if (!isRecord(d) || typeof d['date'] !== 'string' || !isCalendarDate(d['date']) || typeof d['state'] !== 'string' || !STATES.includes(d['state'])) throw new TypeError('history: a day is not readable');
    const uptime = d['uptime'];
    return { date: d['date'], state: d['state'] as HistoryState, uptime: typeof uptime === 'number' && uptime >= 0 && uptime <= 100 ? uptime : null };
  });
  if (new Set(days.map((d) => d.date)).size !== days.length) throw new TypeError('history: a date repeats');
  days.sort((a, b) => (a.date < b.date ? -1 : 1));
  const incidents: HistoryEvent[] = (raw['incidents'] as unknown[]).map((e) => {
    if (!isRecord(e) || typeof e['id'] !== 'string' || typeof e['title'] !== 'string' || typeof e['started_at'] !== 'string' || Number.isNaN(Date.parse(e['started_at']))) {
      throw new TypeError('history: an event is not readable');
    }
    const kind = typeof e['kind'] === 'string' && KINDS.includes(e['kind']) ? (e['kind'] as HistoryEvent['kind']) : 'incident';
    return { id: e['id'], title: e['title'], startedAt: e['started_at'], durationS: count(e['duration_s']), kind };
  });
  const uptime = raw['uptime_90d'];
  return {
    uptime90d: typeof uptime === 'number' && uptime >= 0 && uptime <= 100 ? uptime : null,
    days: days.slice(-MAX_HISTORY_DAYS),
    incidents,
  };
}

function parseOneProbe(raw: unknown): ProbeAnswer {
  const answer = parseProbe(raw);
  if (answer === null) throw new TypeError('services: the probe answer does not match the contract');
  return answer;
}

export const SERVICES_PATH = '/services';
const PAGE_LIMIT = 200;
const MAX_PAGES = 50;

export function createHttpServicesSource(api: ReturnType<typeof useApi>): ServicesSource {
  const one = (id: string): string => `${SERVICES_PATH}/${encodeURIComponent(id)}`;
  return {
    async list(envId, signal) {
      const rows: ServiceRow[] = [];
      const seen = new Set<string>();
      let cursor: string | undefined;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const answer = await api.request({
          path: SERVICES_PATH,
          query: { limit: PAGE_LIMIT, cursor, ...(envId === null ? {} : { env: envId }) },
          signal,
          parse: parseServiceRows,
        });
        rows.push(...answer.rows);
        if (answer.next === null) return rows;
        // a cursor that repeats would loop for ever
        if (seen.has(answer.next)) throw new TypeError('services: the cursor repeats');
        seen.add(answer.next);
        cursor = answer.next;
      }
      // a truncated list would hide services: that is an error, not a short list
      throw new TypeError('services: too many pages');
    },
    get: (id, signal) => api.request({ path: one(id), signal, parse: parseOneRow }),
    checks: (serviceId, envId, signal) => api.request({ path: `${one(serviceId)}/checks`, ...(envId === null ? {} : { query: { env: envId } }), signal, parse: parseCheckRows }),
    history: (serviceId, envId, signal) => api.request({ path: `${one(serviceId)}/history`, ...(envId === null ? {} : { query: { env: envId } }), signal, parse: parseHistory }),
    create: (request, idempotencyKey) => api.request({ method: 'POST', path: SERVICES_PATH, body: request, idempotencyKey, parse: parseOneService }),
    update: (id, request) => api.request({ method: 'PATCH', path: one(id), body: request, parse: parseOneService }),
    probe: (request, signal) => api.request({ method: 'POST', path: '/checks/test', body: request, idempotencyKey: api.newIdempotencyKey(), signal, parse: parseOneProbe }),
  };
}
