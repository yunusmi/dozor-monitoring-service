import { isHostName, isIpLiteral, parseBaseUrl } from '@dozor/core/config';
import { hasRole } from '../../app/public';
import { baseUrlIsValid } from './contract';
import type { ServiceRow, ServiceSummary } from './source';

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

export interface HeatCell {
  /** null: padding (before the first day, to align the weeks). */
  readonly date: string | null;
  readonly state: 'up' | 'degraded' | 'down' | 'none';
}

const DAY_MS = 86_400_000;
const HEAT_DAYS = 90;

/**
 * The cells of the heat map: weeks are columns, rows are Monday to Sunday (UTC, like `uptime_daily`, Q-62). A date the server did not send
 * between the first and the last day is a "none" cell; before the first day the column is padded so every row is one weekday.
 */
export function heatCells(days: readonly { readonly date: string; readonly state: HeatCell['state'] }[]): HeatCell[] {
  const stamps = days.map((d) => Date.parse(`${d.date}T00:00:00Z`)).filter((t) => Number.isFinite(t));
  if (stamps.length === 0) return [];
  const byDate = new Map(days.map((d) => [d.date, d.state]));
  const end = Math.max(...stamps);
  // only the 90 calendar days up to the last date: a stray old date never stretches the span
  const start = Math.max(Math.min(...stamps), end - (HEAT_DAYS - 1) * DAY_MS);
  const cells: HeatCell[] = [];
  const lead = (new Date(start).getUTCDay() + 6) % 7;
  for (let i = 0; i < lead; i += 1) cells.push({ date: null, state: 'none' });
  for (let t = start; t <= end; t += DAY_MS) {
    const date = new Date(t).toISOString().slice(0, 10);
    cells.push({ date, state: byDate.get(date) ?? 'none' });
  }
  return cells;
}

/**
 * Q-62 item 1: a check without environments stays in the list as "not running"; a check of other environments only is not part of this one.
 * `envIds: null` runs everywhere.
 */
export const isNotRunning = (check: { readonly envIds: readonly string[] | null }): boolean => check.envIds !== null && check.envIds.length === 0;
export const belongsTo = (check: { readonly envIds: readonly string[] | null }, envId: string | null): boolean =>
  check.envIds === null || envId === null || isNotRunning(check) || check.envIds.includes(envId);
