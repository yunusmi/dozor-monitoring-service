import { isHostName, isIpLiteral, parseBaseUrl } from '@dozor/core/config';
import { hasRole, isApiError } from '../../app/public';
import { baseUrlIsValid } from './contract';
import { HISTORY_PAGE_LIMIT, type HistoryDay, type HistoryItem, type HistoryPage, type ServiceRow, type ServiceSummary } from './source';

// ---- groups (S2) ----

export type GroupId = 'apps' | 'data' | 'servers';

/**
 * The three groups of the mockup. The mapping of types is an ASSUMPTION (the mockup shows rows, not the rule): http and cron are
 * applications, databases and queues are data, servers and Kubernetes are servers. A type this client does not know goes to the
 * applications (it is never hidden).
 */
const GROUP_OF: Readonly<Record<string, GroupId>> = {
  http: 'apps',
  cron: 'apps',
  postgres: 'data',
  redis: 'data',
  rabbitmq: 'data',
  kafka: 'data',
  server: 'servers',
  k8s: 'servers',
};

export const GROUP_ORDER: readonly GroupId[] = ['apps', 'data', 'servers'];

export const groupOf = (type: string): GroupId => GROUP_OF[type] ?? 'apps';

export interface Group {
  readonly id: GroupId;
  readonly rows: readonly ServiceRow[];
}

/** Non-empty groups in the order of the mockup; rows inside a group by name. */
export function groupServices(rows: readonly ServiceRow[]): Group[] {
  return GROUP_ORDER.map((id) => ({
    id,
    rows: rows.filter((r) => groupOf(r.type) === id).sort((a, b) => a.name.localeCompare(b.name)),
  })).filter((g) => g.rows.length > 0);
}

/** The environment entry of a service, or undefined when the service does not live there. */
export const envEntry = (row: ServiceRow, envId: string | null) => (envId === null ? undefined : row.envs.find((e) => e.env_id === envId));

/** Rows of one environment (a row without an entry there is dropped: fails closed). */
export const rowsOfEnv = (rows: readonly ServiceRow[], envId: string | null): ServiceRow[] => (envId === null ? [] : rows.filter((r) => envEntry(r, envId) !== undefined));

/** Search by name, owner team and address (case and surrounding spaces ignored). */
export function matchesQuery(row: ServiceRow, envId: string | null, query: string): boolean {
  const q = query.normalize('NFC').trim().toLocaleLowerCase();
  if (q === '') return true;
  const hay = [row.name, row.owner_team ?? '', envEntry(row, envId)?.base_url ?? ''].join('\n').toLocaleLowerCase();
  return hay.includes(q);
}

export type DotKind = 'healthy' | 'degraded' | 'problem' | 'unknown';

/** Quiet when healthy; no data and maintenance are "unknown" (a dim ring), never healthy. */
export function dotOf(summary: ServiceSummary | null): DotKind {
  switch (summary?.state) {
    case 'ok': return 'healthy';
    case 'warning': return 'degraded';
    case 'critical': return 'problem';
    default: return 'unknown';
  }
}

// ---- rights ----

export interface Member {
  readonly role: string | null | undefined;
  readonly unrestrictedScope: boolean;
  readonly environments: readonly { readonly id: string }[];
}

/**
 * BUSINESS_LOGIC 1: services are created and changed by engineer, admin and owner. Deny by default: an unknown or missing role gets nothing.
 * The server decides again.
 */
export const canCreate = (member: Member | null | undefined): boolean => member != null && hasRole(member.role, 'engineer');

/**
 * Q-51 item 6: a service is seen when at least one of its environments is in scope, changing needs ALL of them. Unknown (limited and no
 * environment list) fails closed.
 */
export function canChange(member: Member | null | undefined, row: Pick<ServiceRow, 'envs'>): boolean {
  if (!canCreate(member) || member == null) return false;
  if (member.unrestrictedScope) return true;
  // a limited member: the service must live somewhere, and every one of its environments must be in their own list (Q-51 item 6)
  if (row.envs.length === 0) return false;
  const own = new Set(member.environments.map((e) => e.id));
  return row.envs.every((e) => own.has(e.env_id));
}

// ---- address (S5) ----

export const needsAddress = (type: string): boolean => type !== 'cron';

const DEFAULT_PORT: Readonly<Record<string, number>> = { http: 443, postgres: 5432, redis: 6379, rabbitmq: 15672, kafka: 9092, server: 9100, k8s: 443 };

export interface ProbeTarget {
  readonly host: string;
  readonly port: number;
}

/** `invalid`: not an address the contract accepts. `internal`: the cloud must not be asked to knock on it (an agent checks it). `agentOnly`: a public host over plain http://, which only an agent checks. `cloud`: may be probed. */
export type ProbePlan = { readonly kind: 'invalid' } | { readonly kind: 'internal' } | { readonly kind: 'agentOnly' } | { readonly kind: 'cloud'; readonly target: ProbeTarget };

interface Split {
  readonly scheme: 'http' | 'https' | null;
  readonly host: string;
  readonly port: number | null;
}

/** host and port of `host[:port]`, `[v6]:port`, a bare IPv6 or an http(s) URL; null when the text cannot be split. */
function split(value: string): Split | null {
  if (value.includes('://')) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return null;
    }
    const scheme = url.protocol === 'http:' ? 'http' : url.protocol === 'https:' ? 'https' : null;
    return scheme === null ? null : { scheme, host: url.hostname.replace(/^\[|\]$/g, ''), port: url.port === '' ? null : Number(url.port) };
  }
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    if (end < 0) return null;
    const rest = value.slice(end + 1);
    if (rest !== '' && !rest.startsWith(':')) return null;
    return { scheme: null, host: value.slice(1, end), port: rest === '' ? null : Number(rest.slice(1)) };
  }
  const colons = value.split(':').length - 1;
  // more than one colon without brackets is a bare IPv6 address: no port
  if (colons > 1) return { scheme: null, host: value, port: null };
  const i = value.lastIndexOf(':');
  return i >= 0 ? { scheme: null, host: value.slice(0, i), port: Number(value.slice(i + 1)) } : { scheme: null, host: value, port: null };
}

const INTERNAL_SUFFIXES: readonly string[] = ['.local', '.internal', '.localhost', '.lan', '.intranet', '.corp', '.home'];

/**
 * Where a base address may be probed from. The form rules are those of core (`parseBaseUrl` with `via: 'cloud'`): an IP literal, a host
 * with `_` and any http:// address are for agents only. On top of that, `localhost` and the private suffixes are never asked of the cloud.
 * The server decides again (private ranges and SSRF are the checker's job).
 */
export function probePlan(type: string, raw: string): ProbePlan {
  const value = raw.trim();
  if (value === '' || !baseUrlIsValid(value)) return { kind: 'invalid' };
  const parts = split(value);
  if (parts === null || parts.host === '') return { kind: 'invalid' };
  const fallback = parts.scheme === 'http' ? 80 : parts.scheme === 'https' ? 443 : (DEFAULT_PORT[type] ?? 443);
  const port = parts.port ?? fallback;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { kind: 'invalid' };
  const host = parts.host.toLowerCase();
  const bare = host.replace(/\.$/, '');
  if (isIpLiteral(host) || host.includes(':') || isIpLiteral(`[${host}]`)) return { kind: 'internal' };
  if (bare === 'localhost' || INTERNAL_SUFFIXES.some((s) => bare.endsWith(s)) || !bare.includes('.')) return { kind: 'internal' };
  if (!isHostName(bare, false)) return { kind: 'internal' };
  // the last word on the form: what core would not accept for a cloud check is not sent to the cloud
  const core = parseBaseUrl(`https://${host}`, { via: 'cloud', onboarding: false });
  if (!core.ok) return { kind: 'internal' };
  // a public host over plain http:// is not internal, the cloud just does not probe it
  return parts.scheme === 'http' ? { kind: 'agentOnly' } : { kind: 'cloud', target: { host: bare, port } };
}

// ---- the address of one environment, deleting (T-389) ----

export type AddressProblem = 'addressRequired' | 'addressInvalid' | 'addressHttps' | 'addressIp' | 'addressQuery';

/**
 * What is wrong with an address typed for `PUT /services/{id}/envs/{env}`, judged as the API judges it: the contract's `BaseUrl`, and for
 * an http(s) URL the cloud rule of core (`checkAddress` of the services module: https, no IP literal, no credentials, query or
 * fragment). `host[:port]` passes as it is. Empty is refused: to stop checking a service in an environment it is switched off, the
 * address stays (the same as the Terraform provider does, DECISIONS T-324). The server decides again.
 */
export function addressProblem(raw: string): AddressProblem | null {
  const value = raw.trim();
  if (value === '') return 'addressRequired';
  if (!baseUrlIsValid(value)) return 'addressInvalid';
  if (!value.includes('://')) return null;
  const parsed = parseBaseUrl(value, { via: 'cloud', onboarding: false });
  if (parsed.ok) return null;
  switch (parsed.error.code) {
    case 'base_url_https_required': return 'addressHttps';
    case 'base_url_ip_literal': return 'addressIp';
    case 'base_url_has_query_or_fragment': return 'addressQuery';
    default: return 'addressInvalid';
  }
}

/**
 * The outcome of a write nobody knows: no answer, a timeout, a 5xx, a 408, an unreadable 2xx. The change may be done, so the screen says
 * "may already be done" and never "not accepted".
 */
export function outcomeUnknown(error: unknown): boolean {
  if (!isApiError(error)) return true;
  return error.mayHaveBeenApplied || error.status >= 500 || error.status === 408 || error.code === 'idempotency_in_progress';
}

const isRefusedForRights = (error: unknown): boolean =>
  isApiError(error) && (error.status === 403 || error.code === 'forbidden' || error.code === 'env_scope_denied' || error.code === 'insufficient_scope');

export type DeleteProblem = 'gone' | 'forbidden' | 'unknown' | 'other';

/**
 * A failed `DELETE`. `gone` (404 `not_found` of the API) is what was wanted: deleted by someone else, or by the first attempt whose
 * answer was lost. A repeat after `unknown` is safe: it answers 204 or 404. A 404 with any other code (a proxy, a route the API does
 * not know) says nothing about the object: a refusal, never "deleted".
 */
export function readDeleteProblem(error: unknown): DeleteProblem {
  if (outcomeUnknown(error)) return 'unknown';
  if (isApiError(error, 'not_found')) return 'gone';
  if (isRefusedForRights(error)) return 'forbidden';
  return 'other';
}

export type SetEnvProblem = 'field' | 'unconfirmed' | 'limit' | 'gone' | 'forbidden' | 'unknown' | 'other';

/** A failed `PUT /services/{id}/envs/{env}`. Only `body.base_url` is a field of the dialog; the rest is said above the form. */
export function readSetEnvProblem(error: unknown): SetEnvProblem {
  if (outcomeUnknown(error)) return 'unknown';
  if (isApiError(error, 'validation_failed') && error.field === 'body.base_url') return 'field';
  if (isApiError(error, 'domain_not_verified')) return 'unconfirmed';
  if (isApiError(error, 'limit_reached')) return 'limit';
  if (isApiError(error, 'not_found')) return 'gone';
  if (isRefusedForRights(error)) return 'forbidden';
  return 'other';
}

/** The same address in a stable key (one probe per address). */
export const targetKey = (t: ProbeTarget | null): string => (t === null ? '' : `${t.host}:${t.port}`);

/** The host and port of an address that may be probed from the cloud, else null. */
export const probeTarget = (type: string, raw: string): ProbeTarget | null => {
  const plan = probePlan(type, raw);
  return plan.kind === 'cloud' ? plan.target : null;
};

// ---- history (K6) ----

/** Duration as "14 мин" parts: the caller formats the words. */
export function splitDuration(seconds: number): { hours: number; minutes: number } {
  const total = Math.max(0, Math.round(seconds / 60));
  return { hours: Math.floor(total / 60), minutes: total % 60 };
}

/** Whole seconds between two instants (ISO); null when either is not a time or the end is before the start. */
export function secondsBetween(from: string, to: string): number | null {
  const a = Date.parse(from);
  const b = Date.parse(to);
  return Number.isNaN(a) || Number.isNaN(b) || b < a ? null : Math.floor((b - a) / 1000);
}

/** Percent cut (never rounded up) to 2 decimals: 99.996 is 99.99, a missed minute never reads as 100. */
export const cutPct = (value: number): number => (value >= 100 ? 100 : Math.floor(value * 100) / 100);

/** What the history tab keeps of the pages it read: the window (same on every page) and the items, newest first. */
export interface HistoryBatch {
  readonly uptime: number | null;
  readonly days: readonly HistoryDay[];
  readonly items: readonly HistoryItem[];
  /** The cursor to go on from; null: the window is read to its end. */
  readonly next: string | null;
}

/** One request per call of `collectHistory`: a page of the server for a cursor (null: the first one). */
export type HistoryLoader = (cursor: string | null, signal: AbortSignal) => Promise<HistoryPage>;

/**
 * Items the tab shows per "show more", and the most requests one batch may make. The server may answer a page shorter than asked (even
 * empty) while `next_cursor` is set (check changes the caller may not see are filtered after the read), so a batch follows the cursor
 * until it has `want` items, the window ends, or `maxRequests` is reached; then the rest waits for the next press.
 */
export const HISTORY_BATCH = { want: HISTORY_PAGE_LIMIT, maxRequests: 5 } as const;

/** Reads one batch of the history from `cursor`. A cursor the server repeats is an error: following it would loop. */
export async function collectHistory(load: HistoryLoader, cursor: string | null, signal: AbortSignal, limits: { readonly want: number; readonly maxRequests: number } = HISTORY_BATCH): Promise<HistoryBatch> {
  const items: HistoryItem[] = [];
  const seen = new Set<string>(cursor === null ? [] : [cursor]);
  let first: HistoryPage | null = null;
  let next = cursor;
  for (let request = 0; request < Math.max(1, limits.maxRequests); request += 1) {
    const page = await load(next, signal);
    first ??= page;
    items.push(...page.items);
    next = page.next;
    if (next === null || items.length >= limits.want) break;
    if (seen.has(next)) throw new TypeError('history: the cursor repeats');
    seen.add(next);
  }
  if (first === null) throw new TypeError('history: nothing was read');
  return { uptime: first.uptime, days: first.days, items, next };
}

/** The items of every batch in order, each once (a page read again after a refresh may repeat an item at its edge). */
export function mergeHistory(batches: readonly HistoryBatch[]): HistoryItem[] {
  const seen = new Set<string>();
  const out: HistoryItem[] = [];
  for (const b of batches) {
    for (const item of b.items) {
      const key = `${item.kind}:${item.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(item);
    }
  }
  return out;
}

/**
 * Q-62 item 1: a check without environments stays in the list as "not running"; a check of other environments only is not part of this one.
 * `envIds: null` runs everywhere.
 */
export const isNotRunning = (check: { readonly envIds: readonly string[] | null }): boolean => check.envIds !== null && check.envIds.length === 0;
export const belongsTo = (check: { readonly envIds: readonly string[] | null }, envId: string | null): boolean =>
  check.envIds === null || envId === null || isNotRunning(check) || check.envIds.includes(envId);
