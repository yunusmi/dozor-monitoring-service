// The escalation policy of a new incident (Q-56 = A: copied into the incident when it opens) and the wait after its step 0, which
// core/incidents arms the timer with. Pure: the store reads the rows, this file chooses and converts.
import type { EscalationGap } from '@dozor/core/incidents';
import { lookupStep, OnCallError, type Policy, type PolicySnapshot, snapshotPolicy, type Target } from '@dozor/core/oncall';

export interface BindingRow {
  readonly policyId: string;
  readonly serviceId: string | null;
  readonly checkKind: string | null;
  readonly severity: string | null;
}

/**
 * The policy of a check incident: among the bindings that match (a null field is "any"), the most specific one, a service counting
 * more than a kind and a kind more than a severity; equal ones by policy id, so every worker picks the same. null: none matches.
 * The spec does not say which binding wins when several match: this order is the engine's, to be confirmed with the policy screen.
 */
export function chooseBinding(
  bindings: readonly BindingRow[],
  match: { readonly serviceId: string; readonly checkKind: string; readonly severity: string },
): string | null {
  const weight = (b: BindingRow): number => (b.serviceId === null ? 0 : 4) + (b.checkKind === null ? 0 : 2) + (b.severity === null ? 0 : 1);
  const matching = bindings.filter(
    (b) =>
      (b.serviceId === null || b.serviceId === match.serviceId) &&
      (b.checkKind === null || b.checkKind === match.checkKind) &&
      (b.severity === null || b.severity === match.severity),
  );
  matching.sort((a, b) => weight(b) - weight(a) || (a.policyId < b.policyId ? -1 : a.policyId > b.policyId ? 1 : 0));
  return matching[0]?.policyId ?? null;
}

/** A stored target (packages/contracts policies Target) as core/oncall reads it. A schedule without a layer is its primary layer. */
export function toCoreTarget(stored: unknown): Target | null {
  if (stored === null || typeof stored !== 'object') return null;
  const t = stored as Record<string, unknown>;
  const id = t['id'];
  if (typeof id !== 'string') return null;
  if (t['type'] === 'user') return { type: 'user', userId: id };
  if (t['type'] === 'channel') return { type: 'channel', channelId: id };
  if (t['type'] === 'schedule') {
    const layer = t['layer'] ?? 'primary';
    return layer === 'primary' || layer === 'secondary' ? { type: 'schedule', scheduleId: id, layer } : null;
  }
  return null;
}

export interface PolicyRows {
  readonly id: string;
  readonly version: number;
  readonly repeatTimes: number;
  readonly repeatPauseMin: number;
  readonly steps: readonly { readonly delayMin: number; readonly targets: unknown }[];
}

/** What an opening writes about the policy and what it arms the timer with. `problem`: why the copy failed (to be reported). */
export interface OpeningPolicy {
  readonly policyId: string | null;
  /** The column escalation_policy_snapshot: the copy, or `{}` when there is none (no policy, or one that cannot be copied). */
  readonly snapshot: PolicySnapshot | Readonly<Record<string, never>>;
  readonly gap: EscalationGap;
  readonly problem: string | null;
}

export const NO_POLICY: OpeningPolicy = Object.freeze({
  policyId: null,
  snapshot: Object.freeze({}),
  gap: Object.freeze({ kind: 'none' as const }),
  problem: null,
});

/**
 * The copy of the policy and the wait after step 0 (core/oncall lookupStep at index 1 of a new plan). A policy that cannot be copied
 * never stops an opening (core/incidents types.ts EscalationGap): the incident opens with an empty copy and the timer armed for now
 * ("unknown"); the problem is reported, and the escalation timer (T-051) finds a copy it cannot read and must page a person.
 */
export function openingPolicy(rows: PolicyRows | null): OpeningPolicy {
  if (rows === null) return NO_POLICY;
  try {
    const targets = rows.steps.map((step) => {
      const list: unknown = step.targets;
      return Array.isArray(list) ? list.map(toCoreTarget) : null;
    });
    if (targets.some((list) => list === null || list.includes(null))) throw new OnCallError('invalid_policy', 'targets');
    const policy: Policy = {
      id: rows.id,
      version: rows.version,
      repeatTimes: rows.repeatTimes,
      levels: rows.steps.map((step, i) => ({ delayMin: step.delayMin, targets: (targets[i] ?? []) as Target[] })),
    };
    const snapshot = snapshotPolicy(policy, { repeatPauseMin: rows.repeatPauseMin });
    return { policyId: rows.id, snapshot, gap: gapAfterStepZero(snapshot, 0, rows.id), problem: null };
  } catch (error) {
    if (!(error instanceof OnCallError)) throw error;
    return { policyId: rows.id, snapshot: {}, gap: { kind: 'unknown' }, problem: `${error.code}: ${error.field}` };
  }
}

/**
 * The wait after step 0 in a stored copy, for a plan that began at `planBase`: what a release or a lift of an existing incident arms
 * its timer with. An empty copy of an incident without a policy is "none"; a copy that cannot be read is "unknown" (the timer path
 * asks again).
 */
export function gapAfterStepZero(stored: unknown, planBase: number, policyId: string | null): EscalationGap {
  const empty = stored !== null && typeof stored === 'object' && Object.keys(stored).length === 0;
  if (empty && policyId === null) return { kind: 'none' };
  try {
    const step = lookupStep(stored, planBase + 1, { planBase });
    return step === null ? { kind: 'none' } : { kind: 'gap', ms: step.afterMs };
  } catch (error) {
    if (error instanceof OnCallError) return { kind: 'unknown' };
    throw error;
  }
}
