import type { useApi } from '../../app/public';
import type { LatestResultSource } from '../checks/allSource';
import {
  HISTORY_MAX_DAYS,
  HISTORY_MAX_PAGE_ITEMS,
  isKnownHistoryItem,
  parseChecks,
  parseHistoryAnswer,
  parseProbe,
  parseService,
  parseServiceEnv,
  parseServicePage,
  type CheckRecord,
  type CreateRequest,
  type ProbeAnswer,
  type ProbeRequest,
  type ServiceEnvRecord,
  type ServiceRecord,
  type SetEnvRequest,
  type UpdateRequest,
} from './contract';

/**
 * The contract (packages/contracts: services, checks, common) has: `GET/POST /services`, `GET/PATCH /services/{id}`, `GET /services/{id}/checks`
 * and `POST /checks/test`. Every request and answer below is checked against it by wire.test.ts (T-167). ASSUMED, not in the contract,
 * one place to change when the backend decides (1 and 3 are NOT served by the API as of T-167: every row shows "no data" there):
 *
 *   1. `GET /services` rows may carry `summary: {state, checks}`: `state` is the rolled-up ServiceState of the service in the requested
 *      `env` ("ok", "warning", "critical", "no_data", "maintenance"), `checks` an integer. A missing or malformed summary is shown as
 *      "no data" with a dim dot, never as healthy and never as zero.
 *   2. `GET /services?env=<id>` returns only the services that have an entry for that environment; the screen also drops a row that has
 *      none (fails closed). A service with `enabled: false` in the environment is shown, quietly marked "switched off".
 *   3. `GET /services/{id}/checks?env=<id>` rows may carry `stats: {p95_ms, recent[]}` (the last results, oldest first, each "up" or
 *      "down", at most 48) for the mini strip and p95 of S3. A missing `stats` is shown as "no data", never as up.
 *   4. (Served since T-350, read since T-352.) K4 does not read a certificate from the check row (no endpoint serves one there): it reads
 *      the recent raw results of each SSL check (`GET /checks/{id}/results`, their `cert`) the way features/checks does (`latest`, the
 *      LatestResultSource of checks/allSource.ts). No reading is "no data", never "valid".
 *   5. (In the contract since T-342, `servicesHistory`.) `GET /services/{id}/history?env=&cursor=&limit=` -> `{uptime, days[], items[], next_cursor}`
 *      for K6, read by `parseHistory` below; the paging rule (follow short pages) is `collectHistory` of logic.ts.
 *   6. A service that exists in an environment has an entry in `envs`; an environment without an entry means "not used there". The wizard
 *      sends an entry only for an environment whose address was typed (types without an address: every chosen environment with
 *      `base_url: null`). A name that is taken answers 409 `conflict` with `field` = "body.name" (the dotted path, as served).
 *   7. The live address check of the wizard is `POST /checks/test` with `{kind: "tcp", config: {host, port}, env_id, run_from: "fra"}`: a
 *      reachability probe of host and port from a cloud location. It needs no saved service. A private address is not reachable from the
 *      cloud: the answer is a warning ("may need an agent"), never a block.
 *   8. Changing a service needs the role engineer AND every environment of the service in the member's own scope (Q-51 item 6); the server
 *      decides again.
 *
 * A POST (create) takes the Idempotency-Key of the user ACTION (useActionKey); PATCH is idempotent by nature; the probe is a read-like POST
 * that gets a fresh key per call.
 *
 * T-389, from the contract (services.delete, services.setEnv, checks.delete) and the API as built (services.controller, checks.controller):
 *   - `DELETE /services/{id}` -> 204, `services.manage` (engineer and up, every environment of the service in the member's scope). No
 *     Idempotency-Key (the contract takes one only for POST): a repeat after an unknown outcome answers 204 or 404, and 404 means "gone",
 *     which is what was wanted. The database removes with the service (ON DELETE CASCADE): its addresses, its dependencies both ways,
 *     its checks with their results, its deploys and the bindings of escalation policies. Incidents have no foreign key and stay (an open
 *     one is closed by hand or by the orphan janitor); status components, SLOs and maintenance windows keep the id, which then matches nothing.
 *   - `DELETE /checks/{id}` -> 204, `checks.manage`; the results go with the check, its incidents stay as above.
 *   - `PUT /services/{id}/envs/{env}` `{base_url, enabled}` -> ServiceEnv, `services.manage`. Creates the entry when the service had none
 *     there. Idempotent by nature (no key). Refusals: 400 `validation_failed` on `body.base_url` (an http(s) URL that fails the cloud rule
 *     of core), 404 (service or environment), 409 `domain_not_verified` / `limit_reached` (a check of the service would now reach an
 *     unconfirmed host, or the SSL check a new https address needs does not fit), 403 / `env_scope_denied`.
 */
export type ServiceStateValue = string;

export interface ServiceSummary {
  readonly state: ServiceStateValue;
  readonly checks: number;
}

export interface ServiceRow extends Omit<ServiceRecord, 'summary'> {
  /** null: the server did not say. */
  readonly summary: ServiceSummary | null;
}

export interface CheckStats {
  readonly p95Ms: number | null;
  /** Oldest first; only "up" and "down". */
  readonly recent: readonly ('up' | 'down')[];
}

export interface CheckRow extends CheckRecord {
  readonly stats: CheckStats | null;
}

export type HistoryState = 'up' | 'degraded' | 'down' | 'none';

export interface HistoryDay {
  /** UTC day, `YYYY-MM-DD`. */
  readonly date: string;
  readonly state: HistoryState;
  /** Percent of good results that day; null without a judged result. */
  readonly uptime: number | null;
  /** The day is still running (today). */
  readonly partial: boolean;
}

interface ItemBase {
  readonly id: string;
  /** When it started (ISO). */
  readonly at: string;
}

/** One entry of the timeline of K6 (newest first). Strings of the server that are enums stay strings: a newer value is shown neutrally. */
export type HistoryItem =
  | (ItemBase & { readonly kind: 'incident'; readonly envId: string; readonly number: number; readonly title: string; readonly severity: string; readonly status: string; readonly endedAt: string | null })
  | (ItemBase & { readonly kind: 'deploy'; readonly envId: string; readonly version: string; readonly deployedBy: string; readonly source: string })
  | (ItemBase & { readonly kind: 'maintenance'; readonly title: string; readonly endedAt: string })
  | (ItemBase & { readonly kind: 'check_change'; readonly checkId: string; readonly change: string; readonly checkKind: string | null; readonly name: string | null; readonly fields: readonly string[]; readonly actor: string });

/** One page of `GET /services/{id}/history`. `days` and `uptime` are the same on every page of a window. */
export interface HistoryPage {
  readonly from: string;
  readonly to: string;
  /** Percent over the whole days of the window; null without results. */
  readonly uptime: number | null;
  /** Oldest first. */
  readonly days: readonly HistoryDay[];
  /** Newest first; a page may be short (even empty) while `next` is set. */
  readonly items: readonly HistoryItem[];
  readonly next: string | null;
}

/** The endpoints of the services themselves (createHttpServicesSource). */
export interface ServicesEndpoints {
  /** The services visible to the member; `envId` narrows them to one environment. */
  list(envId: string | null, signal: AbortSignal): Promise<readonly ServiceRow[]>;
  get(id: string, signal: AbortSignal): Promise<ServiceRow>;
  checks(serviceId: string, envId: string | null, signal: AbortSignal): Promise<readonly CheckRow[]>;
  /** One page of the history of K6 (the window of the default 91 days); `cursor` null is the first page. */
  history(serviceId: string, envId: string | null, cursor: string | null, signal: AbortSignal): Promise<HistoryPage>;
  create(request: CreateRequest, idempotencyKey: string): Promise<ServiceRecord>;
  update(id: string, request: UpdateRequest): Promise<ServiceRecord>;
  /** `DELETE /services/{id}`: the service with everything that cascades (see above). */
  remove(id: string): Promise<void>;
  /** `PUT /services/{id}/envs/{env}`: the address and the switch of the service in one environment. */
  setEnv(id: string, envId: string, request: SetEnvRequest): Promise<ServiceEnvRecord>;
  /** `DELETE /checks/{id}`: one check of the service, in every environment it runs in, with its results. */
  removeCheck(id: string): Promise<void>;
  /** Live reachability of an address. Rejects on a transport problem; a refused connection is an ANSWER with `ok: false`. */
  probe(request: ProbeRequest, signal: AbortSignal): Promise<ProbeAnswer>;
}

/** What the screens read: the services and, for K4, the recent results of an SSL check (features/checks, `latest`). */
export interface ServicesSource extends ServicesEndpoints, LatestResultSource {}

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
    return { ...rec, stats: readStats(isRecord(row) ? row['stats'] : undefined) };
  });
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** `YYYY-MM-DD` that is a real calendar date. */
function isCalendarDate(v: string): boolean {
  if (!DATE_ONLY.test(v)) return false;
  const t = Date.parse(`${v}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === v;
}
const STATES: readonly string[] = ['up', 'degraded', 'down', 'none'];

/** A percent of the contract (0..100); anything else is "no data", never a number that would read as healthy. */
const percent = (v: number | null): number | null => (v !== null && Number.isFinite(v) && v >= 0 && v <= 100 ? v : null);

/** An instant the screen can place; one it cannot is a broken answer (shown with a retry), never a silently missing event. */
function instant(v: string, what: string): string {
  if (Number.isNaN(Date.parse(v))) throw new TypeError(`history: ${what} is not a time`);
  return v;
}

function readItem(raw: unknown): HistoryItem | null {
  // a kind of a newer server is left out: the screen cannot say what it is
  if (!isKnownHistoryItem(raw)) return null;
  const base = { id: raw.id, at: instant(raw.at, 'an item') };
  switch (raw.kind) {
    case 'incident':
      return { ...base, kind: 'incident', envId: raw.env_id, number: raw.number, title: raw.title, severity: raw.severity, status: raw.status, endedAt: raw.ended_at === null ? null : instant(raw.ended_at, 'an end') };
    case 'deploy':
      return { ...base, kind: 'deploy', envId: raw.env_id, version: raw.version, deployedBy: raw.deployed_by, source: raw.source };
    case 'maintenance':
      return { ...base, kind: 'maintenance', title: raw.title, endedAt: instant(raw.ended_at, 'an end') };
    case 'check_change':
      return { ...base, kind: 'check_change', checkId: raw.check_id, change: raw.change, checkKind: raw.check_kind, name: raw.name, fields: raw.fields.slice(0, 50), actor: raw.actor_type };
  }
}

/**
 * One page of the history. An answer that does not match the contract, a day that is not a calendar date, a repeated day or a time
 * that is not one is an error (the tab shows a retry): a half-read history would hide an outage. An unknown day state is "no data".
 */
export function parseHistory(raw: unknown): HistoryPage {
  const answer = parseHistoryAnswer(raw);
  if (answer === null) throw new TypeError('history: the answer does not match the contract');
  if (answer.days.length > HISTORY_MAX_DAYS || answer.items.length > HISTORY_MAX_PAGE_ITEMS) throw new TypeError('history: the answer is too long');
  const days: HistoryDay[] = answer.days.map((d) => {
    if (!isCalendarDate(d.date)) throw new TypeError('history: a day is not a calendar date');
    return { date: d.date, state: STATES.includes(d.state) ? (d.state as HistoryState) : 'none', uptime: percent(d.uptime), partial: d.partial };
  });
  if (new Set(days.map((d) => d.date)).size !== days.length) throw new TypeError('history: a date repeats');
  days.sort((a, b) => (a.date < b.date ? -1 : 1));
  const items = answer.items.flatMap((x) => { const item = readItem(x); return item === null ? [] : [item]; });
  return {
    from: instant(answer.from, 'the window'),
    to: instant(answer.to, 'the window'),
    uptime: percent(answer.uptime),
    days,
    items,
    next: answer.next_cursor === null || answer.next_cursor === '' ? null : answer.next_cursor,
  };
}

function parseOneEnv(raw: unknown): ServiceEnvRecord {
  const env = parseServiceEnv(raw);
  if (env === null) throw new TypeError('services: the address answer does not match the contract');
  return env;
}

/** A 204 has no body; anything else is not the answer of the contract (for a DELETE the client then reports "may have been applied"). */
export function parseNoContent(raw: unknown): void {
  if (raw !== undefined) throw new TypeError('the answer of a delete has a body');
}

function parseOneProbe(raw: unknown): ProbeAnswer {
  const answer = parseProbe(raw);
  if (answer === null) throw new TypeError('services: the probe answer does not match the contract');
  return answer;
}

export const SERVICES_PATH = '/services';
const PAGE_LIMIT = 200;
const MAX_PAGES = 50;
/** Items asked per history request: one batch of the tab (`HISTORY_BATCH.want`); the server may answer fewer (see `collectHistory`). */
export const HISTORY_PAGE_LIMIT = 20;

/** The services endpoints; the screens add `latest` of features/checks (useSource.ts). */
export function createHttpServicesSource(api: ReturnType<typeof useApi>): ServicesEndpoints {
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
    history: (serviceId, envId, cursor, signal) => api.request({
      path: `${one(serviceId)}/history`,
      query: { limit: HISTORY_PAGE_LIMIT, ...(cursor === null ? {} : { cursor }), ...(envId === null ? {} : { env: envId }) },
      signal,
      parse: parseHistory,
    }),
    create: (request, idempotencyKey) => api.request({ method: 'POST', path: SERVICES_PATH, body: request, idempotencyKey, parse: parseOneService }),
    update: (id, request) => api.request({ method: 'PATCH', path: one(id), body: request, parse: parseOneService }),
    remove: (id) => api.request({ method: 'DELETE', path: one(id), parse: parseNoContent }),
    setEnv: (id, envId, request) => api.request({ method: 'PUT', path: `${one(id)}/envs/${encodeURIComponent(envId)}`, body: request, parse: parseOneEnv }),
    removeCheck: (id) => api.request({ method: 'DELETE', path: `/checks/${encodeURIComponent(id)}`, parse: parseNoContent }),
    probe: (request, signal) => api.request({ method: 'POST', path: '/checks/test', body: request, idempotencyKey: api.newIdempotencyKey(), signal, parse: parseOneProbe }),
  };
}
