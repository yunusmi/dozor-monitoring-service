// Q4 "Здоровье самого Dozor": the state of each part of the installation (API, database, Redis, queues, workers, agents, backups) for
// the operator. `databaseHealth` judges the parts the operator database shows (GET /api/admin/v1/health, T-198); `collectHealth` runs
// probes of other parts side by side with one time limit (for when the worker and the host give probes) and reduces each to a state
// and a fixed code. No message, address, host name or error text of a probe reaches the answer: a probe that throws is `down` with
// `probe_failed`, one that does not answer in time `unknown` with `timeout`.

export const HEALTH_STATES = ['ok', 'degraded', 'down', 'unknown'] as const;
export type HealthState = (typeof HEALTH_STATES)[number];

/** What a probe reports: a state and, for anything but `ok`, a code of its own fixed list (`[a-z0-9_]{1,40}`). */
export interface ProbeReport {
  readonly state: 'ok' | 'degraded' | 'down';
  readonly code?: string;
}

export interface HealthProbe {
  /** `[a-z0-9_]{1,40}`: the key of the part on the screen (`postgres`, `queue_checks`). */
  readonly name: string;
  check(signal: AbortSignal): Promise<ProbeReport>;
}

export interface ComponentHealth {
  readonly name: string;
  readonly state: HealthState;
  readonly code: string | null;
}

export interface HealthSnapshot {
  /** The worst state of all parts (`unknown` counts as worse than `degraded`, better than `down`). */
  readonly state: HealthState;
  readonly components: readonly ComponentHealth[];
}

export const MAX_PROBES = 50;
const KEY = /^[a-z0-9_]{1,40}$/;
const RANK: Readonly<Record<HealthState, number>> = { ok: 0, degraded: 1, unknown: 2, down: 3 };

async function run(probe: HealthProbe, timeoutMs: number): Promise<ComponentHealth> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve('timeout');
    }, timeoutMs);
  });
  try {
    const report = await Promise.race([probe.check(controller.signal), timeout]);
    if (report === 'timeout') return { name: probe.name, state: 'unknown', code: 'timeout' };
    return reportOf(probe.name, report);
  } catch {
    // The error of a probe may carry an address or a host: it is reduced to a code, deliberately not kept.
    return { name: probe.name, state: 'down', code: 'probe_failed' };
  } finally {
    clearTimeout(timer);
  }
}

function reportOf(name: string, report: unknown): ComponentHealth {
  const state: unknown = typeof report === 'object' && report !== null ? Reflect.get(report, 'state') : undefined;
  const code: unknown = typeof report === 'object' && report !== null ? Reflect.get(report, 'code') : undefined;
  if (state !== 'ok' && state !== 'degraded' && state !== 'down') return { name, state: 'unknown', code: 'report_invalid' };
  if (state === 'ok') return { name, state, code: null };
  return { name, state, code: typeof code === 'string' && KEY.test(code) ? code : 'unspecified' };
}

/** The worst of the states; `unknown` is worse than `degraded`, better than `down`; no part known is `unknown`, never "all well". */
export function worstState(states: readonly HealthState[]): HealthState {
  return states.reduce<HealthState>((worst, state) => (RANK[state] > RANK[worst] ? state : worst), states.length === 0 ? 'unknown' : 'ok');
}

/** What the operator database says about the installation (stats_health and stats_outbox of T-197). */
export interface DatabaseHealthCounts {
  readonly agents: number;
  readonly agentsOnline: number;
  readonly checksDueLate: number;
  readonly outbox: readonly { readonly kind: string; readonly pending: number; readonly late: number }[];
}

/**
 * Parts of the installation the API cannot see from the database: the worker processes (check runners, notifier, scheduler leader),
 * Redis, the broker, backups and the disk of the host. They are listed as such, never shown as ok (Q4 needs a probe per part, given by
 * whoever sees it: a heartbeat of the worker, the host).
 */
export const UNMONITORED_PARTS = ['workers', 'notifier', 'redis', 'rabbitmq', 'backups', 'disk'] as const;

/** An outbox kind as a part name: `queue_` and the kind reduced to `[a-z0-9_]`, at most 40 characters. */
export function queuePartName(kind: string): string {
  const reduced = kind.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  return `queue_${reduced === '' ? 'unnamed' : reduced}`.slice(0, 40);
}

/** Outbox kinds shown at most (the rest is summed up in `queue_other`), so the answer stays within MAX_PROBES parts. */
const MAX_QUEUES = 40;

/**
 * The Q4 parts the database shows, judged without probes: the API answers (it runs this) and the database answers (the transaction of
 * the request ran these counts); agents of all companies (degraded while some are offline, as the Q4 mockup marks "2 / 3"); the
 * scheduler (degraded while check runs are late); one queue per outbox kind (degraded while rows are late). A count that is not a count
 * makes its part `unknown`, never ok.
 */
export function databaseHealth(counts: DatabaseHealthCounts): ComponentHealth[] {
  const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  const components: ComponentHealth[] = [
    { name: 'api', state: 'ok', code: null },
    { name: 'postgres', state: 'ok', code: null },
  ];
  if (!count(counts.agents) || !count(counts.agentsOnline) || counts.agentsOnline > counts.agents) {
    components.push({ name: 'agents', state: 'unknown', code: 'report_invalid' });
  } else {
    components.push(counts.agentsOnline < counts.agents ? { name: 'agents', state: 'degraded', code: 'agents_offline' } : { name: 'agents', state: 'ok', code: null });
  }
  if (!count(counts.checksDueLate)) components.push({ name: 'scheduler', state: 'unknown', code: 'report_invalid' });
  else components.push(counts.checksDueLate > 0 ? { name: 'scheduler', state: 'degraded', code: 'checks_due_late' } : { name: 'scheduler', state: 'ok', code: null });
  const queues = new Map<string, HealthState>();
  for (const [index, row] of counts.outbox.entries()) {
    const name = index < MAX_QUEUES ? queuePartName(row.kind) : 'queue_other';
    const state: HealthState = !count(row.pending) || !count(row.late) || row.late > row.pending ? 'unknown' : row.late > 0 ? 'degraded' : 'ok';
    queues.set(name, worstState([queues.get(name) ?? 'ok', state]));
  }
  for (const [name, state] of queues) {
    components.push({ name, state, code: state === 'ok' ? null : state === 'degraded' ? 'outbox_late' : 'report_invalid' });
  }
  return components;
}

/** Runs every probe at once, each at most `timeoutMs`. Names must be unique keys; at most MAX_PROBES probes. */
export async function collectHealth(probes: readonly HealthProbe[], timeoutMs: number): Promise<HealthSnapshot> {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) throw new RangeError('timeoutMs must be an integer between 1 and 60000');
  if (probes.length > MAX_PROBES) throw new RangeError(`at most ${String(MAX_PROBES)} probes`);
  const names = new Set<string>();
  for (const probe of probes) {
    if (typeof probe.name !== 'string' || !KEY.test(probe.name) || names.has(probe.name)) throw new RangeError('probe names are unique keys');
    names.add(probe.name);
  }
  const components = await Promise.all(probes.map((probe) => run(probe, timeoutMs)));
  // No part known is not "all well".
  return { state: worstState(components.map((c) => c.state)), components };
}
