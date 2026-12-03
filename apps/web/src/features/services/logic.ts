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

/**
 * The host and port to knock on for a base address: `host[:port]` or an http(s) URL. A missing port is the port of the scheme, or the
 * usual port of the type. null when the text is not a valid address (the contract decides: nothing is probed that the server would refuse).
 */
export function probeTarget(type: string, raw: string): ProbeTarget | null {
  const value = raw.trim();
  if (value === '' || !baseUrlIsValid(value)) return null;
  let host: string;
  let port: number | null = null;
  let fallback = DEFAULT_PORT[type] ?? 443;
  if (value.includes('://')) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return null;
    }
    host = url.hostname.replace(/^\[|\]$/g, '');
    port = url.port === '' ? null : Number(url.port);
    fallback = url.protocol === 'http:' ? 80 : 443;
  } else if (value.startsWith('[')) {
    const end = value.indexOf(']');
    host = value.slice(1, end);
    const rest = value.slice(end + 2);
    port = rest === '' ? null : Number(rest);
  } else {
    const i = value.lastIndexOf(':');
    host = i >= 0 ? value.slice(0, i) : value;
    port = i >= 0 ? Number(value.slice(i + 1)) : null;
  }
  const finalPort = port ?? fallback;
  return host === '' || !Number.isInteger(finalPort) ? null : { host, port: finalPort };
}

/** The same address in a stable key (one probe per address). */
export const targetKey = (t: ProbeTarget | null): string => (t === null ? '' : `${t.host}:${t.port}`);

// ---- certificates (K4) ----

const DAY_MS = 86_400_000;

/** Whole days left (negative: expired). */
export const daysLeft = (expiresAt: string, now: Date): number => Math.floor((Date.parse(expiresAt) - now.getTime()) / DAY_MS);

export type CertLevel = 'ok' | 'warn' | 'crit';

/** BUSINESS_LOGIC 3: for SSL the threshold is "less than". Expired is always critical. */
export function certLevel(days: number, warnDays: number, critDays: number): CertLevel {
  if (days <= critDays) return 'crit';
  if (days <= warnDays) return 'warn';
  return 'ok';
}

// ---- history (K6) ----

/** Duration as "14 мин" parts: the caller formats the words. */
export function splitDuration(seconds: number): { hours: number; minutes: number } {
  const total = Math.max(0, Math.round(seconds / 60));
  return { hours: Math.floor(total / 60), minutes: total % 60 };
}
