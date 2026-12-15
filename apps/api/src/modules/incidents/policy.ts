// The escalation policy of a new incident (Q-56 = A: copied into the incident when it opens) and the wait after its step 0, which
// core/incidents arms the timer with. The rules are the ONE copy of @dozor/database/incidents (T-240) that apps/worker opens with too;
// its chooseBinding also matches a manual incident (a null service or check kind). The reads below are the worker's IncidentStore reads
// (bindings, policy, admins), statement for statement.
import { ADMINS_POLICY_ID, type BindingMatch, type BindingRow, chooseBinding, type OpeningPolicy, openingPolicy, type PolicyRows } from '@dozor/database/incidents';
import type { Query } from './escalate.ts';

export {
  ADMINS_POLICY_ID,
  adminsCopy,
  type BindingMatch,
  type BindingRow,
  chooseBinding,
  gapAfterStepZero,
  type OpeningPolicy,
  openingPolicy,
  type PolicyRows,
  toCoreTarget,
} from '@dozor/database/incidents';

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
