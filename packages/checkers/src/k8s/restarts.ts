// Restarts of the last 10 minutes. Kubernetes only has a counter since the pod was created, so they are the differences
// between runs, kept by the caller. What is not known exactly is a range: `lower` certainly happened in the window, more
// than `upper` certainly did not. Pure.
import { createHash } from 'node:crypto';
import { isRecord } from '../node/shared/result.ts';
import type { Pod } from './objects.ts';

export const WINDOW_MS = 600_000;
/** Clocks of nodes and of the API server: a container that runs longer than the window plus this did not restart in it. */
const CLOCK_SKEW_MS = 60_000;
/** Together they keep the state below 1 MB whatever the cluster does: 5000 containers, 10,000 records of restarts. */
export const MAX_CONTAINERS = 5000;
const MAX_EVENTS = 64;
const MAX_ALL_EVENTS = 10_000;

/** `[after, until, restarts]`: they happened after one run and until the next one. */
type Restart = readonly [number, number, number];

interface Tracked {
  /**
   * Digest of the pod uid and the container name: names of the target (it may reflect the token) are not stored. A digest
   * hides a long random token; a short or guessable one could be found by trying, also behind a digest.
   */
  readonly id: string;
  readonly count: number;
  /** The counter is known without a gap since this run. */
  readonly since_ms: number;
  readonly events: readonly Restart[];
}

export interface K8sState {
  readonly version: 1;
  /** What was observed: another cluster, namespace or selector starts from nothing. */
  readonly scope: string;
  readonly at_ms: number;
  readonly containers: readonly Tracked[];
}

export interface Range {
  readonly lower: number;
  readonly upper: number;
}

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

function readEvent(value: unknown): Restart | null {
  if (!Array.isArray(value) || value.length !== 3) return null;
  const [after, until, restarts] = value as readonly unknown[];
  return isCount(after) && isCount(until) && isCount(restarts) && after <= until ? [after, until, restarts] : null;
}

function readTracked(value: unknown): Tracked | null {
  if (!isRecord(value)) return null;
  const { id, count, since_ms, events } = value;
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(id) || !isCount(count) || !isCount(since_ms)) return null;
  if (!Array.isArray(events) || events.length > MAX_EVENTS) return null;
  const read: Restart[] = [];
  for (const item of events as readonly unknown[]) {
    const event = readEvent(item);
    if (event === null) return null;
    read.push(event);
  }
  return { id, count, since_ms, events: read };
}

/** A state as the caller kept it, for this scope and from the past; anything else is null. */
export function readState(value: unknown, scope: string, nowMs: number): K8sState | null {
  if (!isRecord(value) || value.version !== 1 || value.scope !== scope) return null;
  const { at_ms, containers } = value;
  if (!isCount(at_ms) || at_ms >= nowMs || !Array.isArray(containers) || containers.length > MAX_CONTAINERS) return null;
  const read: Tracked[] = [];
  for (const item of containers as readonly unknown[]) {
    const tracked = readTracked(item);
    if (tracked === null || tracked.since_ms > at_ms || tracked.events.some((e) => e[1] > at_ms)) return null;
    read.push(tracked);
  }
  return { version: 1, scope, at_ms, containers: read };
}

const idOf = (pod: string, name: string): string => createHash('sha256').update(JSON.stringify([pod, name])).digest('base64url').slice(0, 22);

/**
 * Neighbours become one record, those that together span the shortest time first: their moments get less exact (a wider
 * range), the number of restarts stays, and no record grows on and on, so the old ones leave the window.
 */
function bounded(events: readonly Restart[], max: number): readonly Restart[] {
  if (events.length <= max) return events;
  const kept = [...events];
  while (kept.length > max) {
    let best = 0;
    let shortest = Infinity;
    for (let i = 0; i + 1 < kept.length; i += 1) {
      const span = (kept[i + 1]?.[1] ?? 0) - (kept[i]?.[0] ?? 0);
      if (span < shortest) [best, shortest] = [i, span];
    }
    const [a, b] = [kept[best], kept[best + 1]];
    if (a === undefined || b === undefined) break;
    kept.splice(best, 2, [Math.min(a[0], b[0]), Math.max(a[1], b[1]), a[2] + b[2]]);
  }
  return kept;
}

/** How many records each container may keep: as many as it needs, unless all of them together are too many. */
function shareOf(sizes: readonly number[]): number {
  const total = (max: number): number => sizes.reduce((sum, size) => sum + Math.min(size, max), 0);
  let max = MAX_EVENTS;
  while (max > 1 && total(max) > MAX_ALL_EVENTS) max -= 1;
  return max;
}

export interface Restarts {
  readonly state: K8sState;
  /** By pod uid. A pod without container statuses is not here: nothing is known about it. */
  readonly pods: ReadonlyMap<string, Range>;
}

/**
 * @param serverNowMs time of the API server: creation and start times are compared with it, never with the clock of the
 *   checker; null: those times are not used.
 */
export function trackRestarts(previous: K8sState | null, pods: readonly Pod[], scope: string, nowMs: number, serverNowMs: number | null): Restarts {
  // After a longer gap the differences may be older than the window.
  const usable = previous !== null && nowMs - previous.at_ms <= WINDOW_MS ? previous : null;
  const before = new Map((usable?.containers ?? []).map((c) => [c.id, c]));
  const from = nowMs - WINDOW_MS;
  const ranges = new Map<string, Range>();
  const containers: Tracked[] = [];
  const seen = pods.map((pod) =>
    (pod.containers ?? []).map(({ name, restarts, runningSinceMs }) => {
      const id = idOf(pod.uid, name);
      const last = before.get(id);
      // A counter that went back has started again from zero.
      const delta = last === undefined ? 0 : restarts >= last.count ? restarts - last.count : restarts;
      const events = (last?.events ?? []).filter((e) => e[1] > from);
      if (delta > 0 && usable !== null) events.push([usable.at_ms, nowMs, delta]);
      return { id, restarts, runningSinceMs, events, since_ms: last?.since_ms ?? nowMs };
    }),
  );
  // Nearly all containers have no record at all: their share is for the few that restart.
  const maxEvents = shareOf(seen.flatMap((list) => list.map((c) => c.events.length)));
  for (const [i, pod] of pods.entries()) {
    if (pod.containers === null) continue;
    let lower = 0;
    let upper = 0;
    const isNew = serverNowMs !== null && pod.createdMs !== null && pod.createdMs > serverNowMs - WINDOW_MS && pod.createdMs <= serverNowMs;
    for (const { id, restarts, runningSinceMs, events, since_ms } of seen[i] ?? []) {
      const kept = bounded(events, maxEvents);
      containers.push({ id, count: restarts, since_ms, events: kept });

      const certain = kept.filter((e) => e[0] >= from).reduce((sum, e) => sum + e[2], 0);
      const possible = kept.reduce((sum, e) => sum + e[2], 0);
      const quiet = serverNowMs !== null && runningSinceMs !== null && runningSinceMs < serverNowMs - WINDOW_MS - CLOCK_SKEW_MS;
      if (isNew) {
        // The whole life of the pod lies in the window.
        lower += Math.max(certain, restarts);
        upper += Math.max(possible, restarts);
      } else if (since_ms <= from) {
        lower += certain;
        upper += possible;
      } else {
        // Not observed for the whole window: at most everything the counter has, nothing more when it has run longer.
        lower += certain;
        upper += quiet ? possible : Math.max(possible, restarts);
      }
    }
    ranges.set(pod.uid, { lower, upper });
  }
  return { state: { version: 1, scope, at_ms: nowMs, containers }, pods: ranges };
}
