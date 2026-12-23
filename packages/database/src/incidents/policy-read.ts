// The read of the live escalation policy a new incident copies (Q-56 = A), shared by every path that opens an incident: apps/worker
// IncidentStore.policy (engine, agent offline sweep) and apps/api policyForOpening (manual opening). T-275 made the worker read head and
// steps in one statement; T-437 moved that statement here so the API reads the same way. It runs in the tenant scope of the company
// (dozor_app, app.org_id set, RLS) through the caller's query function, and names org_id as well.
import type { IncidentQuery } from './lock.ts';
import type { PolicyRows } from './policy.ts';

/**
 * Head and steps in ONE statement. The API changes a policy in one transaction (the head with its version, then its steps deleted and
 * inserted again, apps/api oncall store updatePolicy); read in two statements of READ COMMITTED, a change committed between them gave the
 * copy version N with the steps of N+1. One statement reads one snapshot, so the copy is all of N or all of N+1. No row lock: a FOR SHARE
 * on the head would hold every PATCH of the policy until the opening commits, and the copy needs a consistent read, not a frozen policy
 * (a change after it is the next incident's copy). $1 the company, $2 the policy.
 */
export const POLICY_READ_SQL = `SELECT p.id, p.version, p.repeat_times, p.repeat_pause_min,
        (SELECT COALESCE(json_agg(json_build_object('delay_min', s.delay_min, 'targets', s.targets) ORDER BY s.position), '[]'::json)
           FROM policy_steps s WHERE s.org_id = p.org_id AND s.policy_id = p.id) AS steps
   FROM escalation_policies p WHERE p.org_id = $1 AND p.id = $2`;

/** One element of the aggregated steps; an element that is not an object is a step without delay and targets. */
function stepOf(row: unknown): PolicyRows['steps'][number] {
  if (typeof row !== 'object' || row === null || Array.isArray(row)) return { delayMin: Number.NaN, targets: undefined };
  return { delayMin: Number(Reflect.get(row, 'delay_min')), targets: Reflect.get(row, 'targets') };
}

/** The live policy `policyId` of the company, head and steps of one version; null: no such policy (deleted, or another company's). */
export async function readPolicy(query: IncidentQuery, orgId: string, policyId: string): Promise<PolicyRows | null> {
  const head = (await query(POLICY_READ_SQL, [orgId, policyId]))[0];
  if (head === undefined) return null;
  // json_agg always gives a list of objects. Anything else becomes a step without targets, which openingPolicy refuses (the incident
  // gets the admins' copy and the problem is reported), never a policy that silently lost its steps.
  const listed: unknown = head['steps'];
  const steps = Array.isArray(listed) ? listed.map((row: unknown) => stepOf(row)) : [stepOf(null)];
  return {
    id: String(head['id']),
    version: Number(head['version']),
    repeatTimes: Number(head['repeat_times']),
    repeatPauseMin: Number(head['repeat_pause_min']),
    steps,
  };
}
