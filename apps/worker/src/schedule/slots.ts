// Pure scheduling arithmetic: which slot a claimed due row runs, when the check is due next, and the key of one run.
// The grid of a check is `k * interval + jitter(check)` (core/checks): the offset is derived from the check id, so every restart and
// every scheduler instance computes the same instants, and checks of the same interval are spread over the interval instead of bunching.
import { jitterMs, nextRunAt } from '@dozor/core/checks';
import { CLOUD_REGIONS } from '@dozor/contracts/common';

export type CloudLocation = (typeof CLOUD_REGIONS)[number];

export interface SlotPlan {
  /** The scheduled instant this run belongs to (epoch ms): `round_at` of the result, part of the idempotency key. */
  readonly slotAt: number;
  /** After this instant the run is pointless (the next slot is due): a consumer drops the job instead of running it late. */
  readonly expiresAt: number;
  /** The next due time written back to check_due: the first grid point strictly after `now`. */
  readonly nextDueAt: number;
}

/** First due time of a check that has no row yet: the next point of its grid. */
export function firstDueAt(checkId: string, intervalS: number, now: number): number {
  return nextRunAt(checkId, intervalS, now);
}

/** The latest point of the check's grid at or before `at`. */
export function gridAtOrBefore(checkId: string, intervalS: number, at: number): number {
  const intervalMs = intervalS * 1000;
  const offset = jitterMs(checkId, intervalS);
  return Math.floor((at - offset) / intervalMs) * intervalMs + offset;
}

/**
 * The run of a claimed due row. A row that is late by less than one interval runs its own slot; a row that is later (the worker was down,
 * the interval changed) runs the latest grid point instead of catching up on every missed one, so a restart never bursts. Both are
 * deterministic for a given row and clock, and a slot is only ever claimed by one transaction because the claim moves `due_at` past it.
 */
export function planSlot(checkId: string, intervalS: number, dueAt: number, now: number): SlotPlan {
  const intervalMs = intervalS * 1000;
  const slotAt = now - dueAt < intervalMs ? dueAt : Math.max(dueAt, gridAtOrBefore(checkId, intervalS, now));
  return { slotAt, expiresAt: slotAt + intervalMs, nextDueAt: nextRunAt(checkId, intervalS, Math.max(now, slotAt)) };
}

/** The idempotency key of one run: one check, environment and location in one slot. */
export function runKey(orgId: string, checkId: string, envId: string, location: string, slotAt: number): string {
  return `${orgId}/${checkId}/${envId}/${location}/${slotAt}`;
}

const CLOUD: ReadonlySet<string> = new Set(CLOUD_REGIONS);

export function isCloudLocation(location: string): location is CloudLocation {
  return CLOUD.has(location);
}

/** The cloud locations of `run_from`, in a fixed order. Agent locations (`agent:<id>`) run through the agent gateway, not here. */
export function cloudLocations(runFrom: readonly string[]): CloudLocation[] {
  return CLOUD_REGIONS.filter((region) => runFrom.includes(region));
}

export interface ServiceEnvRow {
  readonly envId: string;
  /** 'agent': the address is reachable only from the customer's network; a cloud location never probes it. */
  readonly addressVia: 'cloud' | 'agent';
}

/**
 * The environments a cloud run covers: the check's own list (`env_ids`, NULL = every environment of the service), limited to the
 * environments that are enabled for the service, not archived and reachable from the cloud. `serviceEnvs` holds only such rows of the
 * check's service (the query filters enabled and archived).
 */
export function cloudEnvironments(envIds: readonly string[] | null, serviceEnvs: readonly ServiceEnvRow[]): string[] {
  const reachable = serviceEnvs.filter((row) => row.addressVia === 'cloud').map((row) => row.envId);
  const wanted = envIds === null ? null : new Set(envIds);
  return [...new Set(reachable)].filter((envId) => wanted === null || wanted.has(envId)).sort();
}
