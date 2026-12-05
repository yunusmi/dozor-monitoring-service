// The escalation policy of a new incident (Q-56 = A: copied into the incident when it opens) and the wait after its step 0, which
// core/incidents arms the timer with. The API cannot import apps/worker, so this is apps/worker/src/incidents/policy.ts and the
// policy reads of store.ts (T-050) rebuilt with the SAME rules and statements; policy.test.ts repeats the worker's cases
// ("policy of a new incident" of pure.test.ts) as shared vectors. A change of either side must change both (moving them into a shared
// package is T-240). The one addition is the match of a manual incident (`chooseBinding` with a null service or check kind).
import type { EscalationGap } from '@dozor/core/incidents';
import {
  DEFAULT_REPEAT_PAUSE_MIN,
  lookupStep,
  MAX_TARGETS_PER_LEVEL,
  OnCallError,
  type Policy,
  type PolicySnapshot,
  snapshotPolicy,
  type Target,
} from '@dozor/core/oncall';
import type { Query } from './escalate.ts';

export interface BindingRow {
  readonly policyId: string;
  readonly serviceId: string | null;
  readonly checkKind: string | null;
  readonly severity: string | null;
}

/**
 * What a new incident is matched by. The engine always has a service and a check kind; a manual incident may have no service and
 * never has a check kind. A null here is matched by no binding that names the field (a binding for "service X" does not bind an
 * incident without a service), a null binding field matches anything, as in the worker.
 */
export interface BindingMatch {
  readonly serviceId: string | null;
  readonly checkKind: string | null;
  readonly severity: string;
}

/**
 * The policy of a new incident: among the bindings that match (a null field is "any"), the most specific one, a service counting more
 * than a kind and a kind more than a severity; equal ones by policy id, so every writer picks the same. null: none matches.
 * The worker's chooseBinding, the order of which is interim (Q-85 (1)).
 */
export function chooseBinding(bindings: readonly BindingRow[], match: BindingMatch): string | null {
  const weight = (b: BindingRow): number => (b.serviceId === null ? 0 : 4) + (b.checkKind === null ? 0 : 2) + (b.severity === null ? 0 : 1);
  const fits = (field: string | null, wanted: string | null): boolean => field === null || (wanted !== null && field === wanted);
  const matching = bindings.filter((b) => fits(b.serviceId, match.serviceId) && fits(b.checkKind, match.checkKind) && fits(b.severity, match.severity));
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

/** What an opening writes about the policy and what it arms the timer with. `problem`: why the bound policy could not be copied. */
export interface OpeningPolicy {
  /** The column policy_id: the bound policy (also one that could not be copied), null when none is bound. */
  readonly policyId: string | null;
  /** The column escalation_policy_snapshot: always a copy core/oncall readSnapshot accepts, never `{}`. */
  readonly snapshot: PolicySnapshot;
  readonly gap: EscalationGap;
  readonly problem: string | null;
}

/** Id of the copy of an incident without a policy (packages/database ops area adminsSnapshot). */
export const ADMINS_POLICY_ID = 'admins';

/**
 * The copy an incident stores when no policy is bound to it, or the bound one cannot be copied (Q-40): one level with the admins
 * (owners first) as targets, version 1, no repeat, at most MAX_TARGETS_PER_LEVEL of them (DECISIONS 2026-12-05, T-050).
 */
export function adminsCopy(adminIds: readonly string[]): PolicySnapshot {
  const targets = adminIds.slice(0, MAX_TARGETS_PER_LEVEL).map((userId): Target => ({ type: 'user', userId }));
  return snapshotPolicy({ id: ADMINS_POLICY_ID, version: 1, repeatTimes: 0, levels: [{ delayMin: 0, targets }] }, { repeatPauseMin: DEFAULT_REPEAT_PAUSE_MIN });
}

/**
 * The copy of the bound policy and the wait after step 0. Without a bound policy the incident gets the copy of the admins. A bound
 * policy that cannot be copied never stops an opening: the incident opens with the copy of the admins, keeps policy_id for display,
 * and the problem is reported.
 */
export function openingPolicy(rows: PolicyRows | null, adminIds: readonly string[]): OpeningPolicy {
  const admins = (policyId: string | null, problem: string | null): OpeningPolicy => {
    const snapshot = adminsCopy(adminIds);
    return { policyId, snapshot, gap: gapAfterStepZero(snapshot, 0, policyId), problem };
  };
  if (rows === null) return admins(null, null);
  try {
    const targets = rows.steps.map((step) => {
      const list: unknown = step.targets;
      return Array.isArray(list) ? list.map(toCoreTarget) : null;
    });
    const sound = targets.every((list): list is Target[] => list !== null && !list.includes(null));
    if (!sound) throw new OnCallError('invalid_policy', 'targets');
    const policy: Policy = {
      id: rows.id,
      version: rows.version,
      repeatTimes: rows.repeatTimes,
      levels: rows.steps.map((step, i) => ({ delayMin: step.delayMin, targets: targets[i] ?? [] })),
    };
    const snapshot = snapshotPolicy(policy, { repeatPauseMin: rows.repeatPauseMin });
    return { policyId: rows.id, snapshot, gap: gapAfterStepZero(snapshot, 0, rows.id), problem: null };
  } catch (error) {
    if (!(error instanceof OnCallError)) throw error;
    return admins(rows.id, `${error.code}: ${error.field}`);
  }
}

/**
 * The wait after step 0 in a stored copy, for a plan that began at `planBase`: what a release of an existing incident arms its timer
 * with. A copy that cannot be read is "unknown" (the timer path asks again); an empty one without a policy is "none".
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

// ---- the reads of the worker's IncidentStore (bindings, policy, admins), statement for statement -------------------------------

export async function readBindings(query: Query, orgId: string): Promise<BindingRow[]> {
  const rows = await query('SELECT policy_id, service_id, check_kind, severity FROM policy_bindings WHERE org_id = $1', [orgId]);
  const orNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);
  return rows.map((row) => ({ policyId: String(row['policy_id']), serviceId: orNull(row['service_id']), checkKind: orNull(row['check_kind']), severity: orNull(row['severity']) }));
}

export async function readPolicy(query: Query, orgId: string, policyId: string): Promise<PolicyRows | null> {
  const head = (await query('SELECT id, version, repeat_times, repeat_pause_min FROM escalation_policies WHERE org_id = $1 AND id = $2', [orgId, policyId]))[0];
  if (head === undefined) return null;
  const steps = await query('SELECT delay_min, targets FROM policy_steps WHERE org_id = $1 AND policy_id = $2 ORDER BY position', [orgId, policyId]);
  return {
    id: String(head['id']),
    version: Number(head['version']),
    repeatTimes: Number(head['repeat_times']),
    repeatPauseMin: Number(head['repeat_pause_min']),
    steps: steps.map((row) => ({ delayMin: Number(row['delay_min']), targets: row['targets'] })),
  };
}

/** Owners and admins of the company who may see the environment, owners first: the targets of the admins copy (Q-40, Q-92). */
export async function readAdmins(query: Query, orgId: string, envId: string): Promise<string[]> {
  const rows = await query(
    `SELECT user_id FROM memberships
      WHERE org_id = $1 AND role IN ('owner', 'admin') AND (scope_kind = 'all' OR $2::uuid = ANY (env_scope))
      ORDER BY role = 'owner' DESC, user_id LIMIT 100`,
    [orgId, envId],
  );
  return rows.map((row) => String(row['user_id']));
}

/** The engine's #openingPolicy: the bound policy, or the admins copy (the admins are read only when the incident gets their copy). */
export async function policyForOpening(query: Query, orgId: string, envId: string, match: BindingMatch): Promise<OpeningPolicy> {
  const policyId = chooseBinding(await readBindings(query, orgId), match);
  const rows = policyId === null ? null : await readPolicy(query, orgId, policyId);
  const copied = openingPolicy(rows, []);
  return copied.snapshot.policyId === ADMINS_POLICY_ID ? openingPolicy(rows, await readAdmins(query, orgId, envId)) : copied;
}
