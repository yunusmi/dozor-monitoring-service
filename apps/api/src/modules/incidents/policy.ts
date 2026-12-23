// The escalation policy of a new incident (Q-56 = A: copied into the incident when it opens) and the wait after its step 0, which
// core/incidents arms the timer with. The rules are the ONE copy of @dozor/database/incidents (T-240) that apps/worker opens with too;
// its chooseBinding also matches a manual incident (a null service or check kind). The live policy is read by readPolicy of that
// package, the one statement (head and steps, T-275) the worker's IncidentStore.policy reads with as well (T-437). The bindings and the
// admins are read below by statements of the API's own; the worker reads the same rows (same filters, admins in the same order, at most
// 100) inside its decision context. Only the policy read is shared code.
import { ADMINS_POLICY_ID, type BindingMatch, type BindingRow, chooseBinding, type OpeningPolicy, openingPolicy, readPolicy } from '@dozor/database/incidents';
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
  readPolicy,
  toCoreTarget,
} from '@dozor/database/incidents';

// ---- the bindings and the admins (the rows the worker's decision context reads) ---------------------------------------------------

export async function readBindings(query: Query, orgId: string): Promise<BindingRow[]> {
  const rows = await query('SELECT policy_id, service_id, check_kind, severity FROM policy_bindings WHERE org_id = $1', [orgId]);
  const orNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);
  return rows.map((row) => ({ policyId: String(row['policy_id']), serviceId: orNull(row['service_id']), checkKind: orNull(row['check_kind']), severity: orNull(row['severity']) }));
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

/**
 * The engine's #openingPolicy: the bound policy, or the admins copy (the admins are read only when the incident gets their copy). The
 * bound policy is one version of it, whatever a PATCH commits meanwhile (readPolicy).
 */
export async function policyForOpening(query: Query, orgId: string, envId: string, match: BindingMatch): Promise<OpeningPolicy> {
  const policyId = chooseBinding(await readBindings(query, orgId), match);
  const rows = policyId === null ? null : await readPolicy(query, orgId, policyId);
  const copied = openingPolicy(rows, []);
  return copied.snapshot.policyId === ADMINS_POLICY_ID ? openingPolicy(rows, await readAdmins(query, orgId, envId)) : copied;
}
