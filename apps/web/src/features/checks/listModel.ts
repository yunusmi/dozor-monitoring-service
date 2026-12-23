// G1 as data: the rows of the list, their filter groups, order, target text, interval, locations and state. Pure functions, no React.
import { certView, thresholdsOf, type CertView, type Latest } from './cert';
import { CLOUD_REGIONS } from './contract';
import type { AllChecksItem } from './allSource';
import { ENGINE_AGENTS_IN_QUORUM, quorumShortfall, type QuorumShortfall } from './quorum';

/** The chips of the mockup (`Все`, HTTP, SSL, `Базы и очереди`, `Серверы`, Heartbeat, K8s) and two the mockup has no rows for. */
export const FILTERS = ['all', 'http', 'ssl', 'data', 'servers', 'heartbeat', 'k8s', 'network', 'other'] as const;
export type FilterId = (typeof FILTERS)[number];
type GroupId = Exclude<FilterId, 'all'>;

/**
 * The kinds of each chip, in the order the rows are shown (the mockup: HTTP, SSL, Postgres, Redis, RabbitMQ, server). ASSUMPTION: Kafka is
 * a queue, so it goes to "Базы и очереди"; TCP and DNS have no chip in the mockup and get "Сеть"; a kind of a newer server goes to
 * "Другие". A chip with no checks is not shown (unless it is the chosen one).
 */
const GROUP_KINDS: Readonly<Record<GroupId, readonly string[]>> = {
  http: ['http'],
  ssl: ['ssl'],
  data: ['postgres', 'redis', 'rabbitmq', 'kafka'],
  servers: ['node'],
  heartbeat: ['heartbeat'],
  k8s: ['k8s'],
  network: ['tcp', 'dns'],
  other: [],
};
const KIND_ORDER: readonly string[] = FILTERS.flatMap((f) => (f === 'all' ? [] : GROUP_KINDS[f]));

export function groupOf(kind: string): GroupId {
  for (const f of FILTERS) if (f !== 'all' && GROUP_KINDS[f].includes(kind)) return f;
  return 'other';
}

export type RowState = 'up' | 'down' | 'warning' | 'none';

export type FromText =
  | { readonly kind: 'regions'; readonly count: number }
  | { readonly kind: 'cloud' }
  | { readonly kind: 'agents'; readonly count: number }
  | { readonly kind: 'mixed' }
  | { readonly kind: 'ping' }
  | { readonly kind: 'none' };

export type EveryText =
  | { readonly kind: 'seconds' | 'minutes' | 'hours'; readonly count: number }
  | { readonly kind: 'cron' }
  | { readonly kind: 'none' };

export interface Row {
  readonly id: string;
  readonly serviceId: string;
  readonly serviceName: string;
  /** Every environment of the service (the rights rule of Q-51). */
  readonly serviceEnvIds: readonly string[];
  readonly kind: string;
  /** What the check looks at, as data (an address, `host:port`, a schedule); never translated. */
  readonly target: string;
  readonly every: EveryText;
  readonly from: FromText;
  readonly state: RowState;
  /** SSL: days until the certificate the check last saw expires (negative: expired); null when there is no reading. */
  readonly sslDaysLeft: number | null;
  /** SSL: what K4 shows on the row; null for every other kind. */
  readonly cert: CertView | null;
  /** T-423 (Q-20): the quorum of the check can never be met (quorum.ts); null when it can or there is none. */
  readonly quorum: QuorumShortfall | null;
}

const text = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : '');
const hostPort = (c: Readonly<Record<string, unknown>>): string => (text(c['port']) === '' ? text(c['host']) : `${text(c['host'])}:${text(c['port'])}`);

/** The target of a check, as the mockup writes it under the name: the address of an HTTP check, `host:port`, the schedule of a heartbeat. */
export function targetOf(kind: string, config: Readonly<Record<string, unknown>>, baseUrl: string | null): string {
  switch (kind) {
    case 'http': {
      const path = text(config['path']);
      return baseUrl === null ? path : `${baseUrl.replace(/\/+$/, '')}${path}`;
    }
    case 'ssl':
    case 'tcp':
    case 'redis':
      return hostPort(config);
    case 'postgres': {
      const db = text(config['db']);
      return db === '' ? hostPort(config) : `${hostPort(config)}/${db}`;
    }
    case 'dns':
      return [text(config['name']), text(config['type'])].filter((x) => x !== '').join(' · ');
    case 'rabbitmq':
      return text(config['mgmt_url']);
    case 'kafka': {
      const brokers = Array.isArray(config['brokers']) ? config['brokers'].map(text).filter((b) => b !== '') : [];
      const first = brokers[0];
      if (first === undefined) return '';
      return brokers.length === 1 ? first : `${first} +${String(brokers.length - 1)}`;
    }
    case 'k8s':
      return [text(config['namespace']), text(config['selector'])].filter((x) => x !== '').join(' · ');
    case 'node':
      return text(config['url']);
    case 'heartbeat':
      return [text(config['cron']), text(config['tz'])].filter((x) => x !== '').join(' · ');
    default:
      return '';
  }
}

export function everyOf(kind: string, intervalS: number | null): EveryText {
  if (kind === 'heartbeat') return { kind: 'cron' };
  if (intervalS === null || !Number.isInteger(intervalS) || intervalS <= 0) return { kind: 'none' };
  if (intervalS % 3600 === 0) return { kind: 'hours', count: intervalS / 3600 };
  if (intervalS % 60 === 0) return { kind: 'minutes', count: intervalS / 60 };
  return { kind: 'seconds', count: intervalS };
}

const REGIONS: readonly string[] = CLOUD_REGIONS;

/** Where a check runs from, in the words of the mockup: "3 региона", "облако" (one region), "агент", or both. */
export function fromOf(kind: string, runFrom: readonly string[]): FromText {
  if (kind === 'heartbeat') return { kind: 'ping' };
  const unique = [...new Set(runFrom)];
  const cloud = unique.filter((f) => REGIONS.includes(f)).length;
  const agents = unique.filter((f) => f.startsWith('agent:')).length;
  if (cloud > 0 && agents > 0) return { kind: 'mixed' };
  if (cloud > 1) return { kind: 'regions', count: cloud };
  if (cloud === 1) return { kind: 'cloud' };
  if (agents > 0) return { kind: 'agents', count: agents };
  return { kind: 'none' };
}

/**
 * The state of the dot. The last run decides ("down" is a failure, "up" healthy); an SSL check also by its certificate (the days the
 * API served, levelled by the thresholds of the check in core) and its decisive recent result, the worse of them (K4, cert.ts).
 * Nothing known is "none" (a dim ring), never healthy.
 */
export function stateOf(item: AllChecksItem, latest: Latest | null = null): { state: RowState; sslDaysLeft: number | null; cert: CertView | null } {
  const { check } = item;
  const recent = check.stats?.recent ?? [];
  const last = recent[recent.length - 1];
  const cert = check.kind === 'ssl' ? certView(latest?.cert ?? null, thresholdsOf(check.config), latest?.result ?? null) : null;
  const sslLevel = cert === null || cert.source === 'none' ? null : cert.level;
  const sslDaysLeft = cert?.source === 'cert' ? cert.daysLeft : null;
  if (last === 'down' || sslLevel === 'critical' || sslLevel === 'failed') return { state: 'down', sslDaysLeft, cert };
  if (sslLevel === 'warning') return { state: 'warning', sslDaysLeft, cert };
  if (last === 'up' || sslLevel === 'ok') return { state: 'up', sslDaysLeft, cert };
  return { state: 'none', sslDaysLeft, cert };
}

export function toRows(items: readonly AllChecksItem[], latest: ReadonlyMap<string, Latest> = new Map()): Row[] {
  return items.map((item) => {
    const { service, check } = item;
    const { state, sslDaysLeft, cert } = stateOf(item, latest.get(check.id) ?? null);
    return {
      id: check.id,
      serviceId: service.id,
      serviceName: service.name,
      serviceEnvIds: service.envIds,
      kind: check.kind,
      target: targetOf(check.kind, check.config, service.baseUrl),
      every: everyOf(check.kind, check.intervalS),
      from: fromOf(check.kind, check.runFrom),
      state,
      sslDaysLeft,
      cert,
      quorum: quorumShortfall(check.kind, check.runFrom, check.minLocations, ENGINE_AGENTS_IN_QUORUM),
    };
  });
}

/** By the order of the chips and the kinds inside them, then by service and target: the same list in the same order every time. */
export function sortRows(rows: readonly Row[]): Row[] {
  const rank = (kind: string): number => {
    const i = KIND_ORDER.indexOf(kind);
    return i < 0 ? KIND_ORDER.length : i;
  };
  return [...rows].sort((a, b) => rank(a.kind) - rank(b.kind) || a.kind.localeCompare(b.kind) || a.serviceName.localeCompare(b.serviceName) || a.target.localeCompare(b.target) || a.id.localeCompare(b.id));
}

export function countByFilter(rows: readonly Row[]): Readonly<Record<FilterId, number>> {
  const counts: Record<FilterId, number> = { all: rows.length, http: 0, ssl: 0, data: 0, servers: 0, heartbeat: 0, k8s: 0, network: 0, other: 0 };
  for (const row of rows) counts[groupOf(row.kind)] += 1;
  return counts;
}

export const applyFilter = (rows: readonly Row[], filter: FilterId): Row[] => (filter === 'all' ? [...rows] : rows.filter((r) => groupOf(r.kind) === filter));

/** "All" always; a group when it has checks or is the chosen one (so the choice never disappears under the person's hands). */
export const shownFilters = (counts: Readonly<Record<FilterId, number>>, selected: FilterId): FilterId[] =>
  FILTERS.filter((f) => f === 'all' || f === selected || counts[f] > 0);
