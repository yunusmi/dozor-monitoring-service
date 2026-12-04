// Q4 "Здоровье самого Dozor": the state of each part of the installation (API, database, Redis, queues, workers, agents, backups) for
// the operator. Each part is a probe given by whoever can see it; this file runs them side by side with one time limit and reduces
// each to a state and a fixed code. No message, address, host name or error text of a probe reaches the answer: a probe that throws
// is `down` with `probe_failed`, one that does not answer in time `unknown` with `timeout`.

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
  const state = components.reduce<HealthState>((worst, c) => (RANK[c.state] > RANK[worst] ? c.state : worst), components.length === 0 ? 'unknown' : 'ok');
  return { state, components };
}
