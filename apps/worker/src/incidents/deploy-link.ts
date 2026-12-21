// "Possibly caused by deploy X" at the opening (BUSINESS_LOGIC 10, T-379): the statements the engine links a new incident with. The rule
// is core `findDeployLink` (the latest deploy of a related service in the environment of the incident, at most the window before its
// start); the note it gives (`note`, `{kind: possible_deploy, deployId, version}`) is one more event of the opening statement
// (store.ts openIncident), so it exists if and only if the incident does, and the `incident.opened` realtime row of that statement
// announces it with the incident (the panel reads the incident and its timeline as committed, as for every other event of an opening).
//
// The other path is the deploy API (apps/api/src/modules/deploys/link.ts): a deploy stored after the incident links back. The two must
// never disagree nor link twice:
//  - the same input: the related services are the service and the services it depends on (service_deps, one level, suggested ones too),
//    the deploys of the environment of the incident with `at` between start - window and start (the database instants, compared
//    in the statement as the API does), at most core DEPLOY_LINK_MAX_CANDIDATES of them, newest first; the same window (params.ts,
//    core INTERIM_DEPLOY_LINK_WINDOW_MS, which the API imports too); the same rule and note shape;
//  - no deploy is missed by both: the API reads the service_envs rows of the deployed service FOR SHARE before it stores the deploy (a
//    deploy is only accepted for a service of the environment), and an opening locks the service_envs rows of the related services in
//    its environment FOR NO KEY UPDATE (DEPLOY_FENCE, in the statement that takes the company row, after it) before it reads the deploys
//    in a later statement. Whichever comes second waits for the COMMIT of the other and then sees its row: an opening sees a deploy that
//    was being stored, a deploy sees the incident that was opening and links back;
//  - no note twice: the API skips an incident that already has a note of the deploy, and the unique index of migration 0003-02
//    (incident_events_deploy_note_key) refuses a second one. A new incident has no note yet, so the note of the opening never collides.
// A redelivered result or a second worker that loses the opening rolls back its whole transaction, the note with it.
// Not fenced (accepted): a service_envs row or a dependency created while the opening runs; the deploy then links back only when it is
// committed after the incident.
import { type Deploy, DEPLOY_LINK_MAX_CANDIDATES } from '@dozor/core/incidents';
import { ms, type Statement } from './rows.ts';

/** Deploys read for one opening at most: core DEPLOY_LINK_MAX_CANDIDATES, the bound the API reads one incident's deploys with too. */
export const MAX_CANDIDATE_DEPLOYS = DEPLOY_LINK_MAX_CANDIDATES;

/** The ids of the related services of the root service `root` (a parameter), company `$1`: the service and what it depends on. */
const relatedSql = (root: string): string =>
  `SELECT ${root}::uuid AS service_id UNION SELECT dep.depends_on_id FROM service_deps dep WHERE dep.org_id = $1 AND dep.service_id = ${root}::uuid`;

/**
 * The CTE `fence` of the company row statement of an opening (store.ts decide): the service_envs rows of the related services in the
 * environment `env`, locked FOR NO KEY UPDATE in service id order, only after the CTE `after` (the company row lock) has a row. The
 * statement must reference `fence` (an unreferenced SELECT CTE is not run).
 */
export function fenceCte(env: string, root: string, after: string): string {
  return `fence AS MATERIALIZED (SELECT 1 AS found FROM service_envs se
             WHERE se.org_id = $1 AND se.env_id = ${env}::uuid AND EXISTS (SELECT 1 FROM ${after})
               AND se.service_id IN (${relatedSql(root)})
             ORDER BY se.service_id FOR NO KEY UPDATE OF se)`;
}

/** What one opening reads to link: the related services and the candidate deploys, newest first. */
export interface DeployCandidates {
  readonly related: ReadonlySet<string>;
  readonly deploys: readonly Deploy[];
}

/**
 * The related services and the candidate deploys of an incident of `rootServiceId` in `envId` that starts at `startedAt`, in one
 * statement. Run AFTER the fence (a later statement than the lock): its snapshot sees every deploy whose request held the fence.
 */
export function candidatesStatement(orgId: string, envId: string, rootServiceId: string, startedAt: number, windowMs: number, limit = MAX_CANDIDATE_DEPLOYS): Statement {
  return {
    sql: `WITH rel AS (${relatedSql('$2')})
          SELECT 'r' AS part, rel.service_id, NULL::uuid AS id, NULL::uuid AS env_id, NULL::text AS version, NULL::timestamptz AS at FROM rel
          UNION ALL
          (SELECT 'd', d.service_id, d.id, d.env_id, d.version, d.at FROM deploys d
            WHERE d.org_id = $1 AND d.env_id = $3 AND d.service_id IN (SELECT service_id FROM rel) AND d.at >= $4 AND d.at <= $5
            ORDER BY d.at DESC, d.id DESC LIMIT $6)`,
    values: [orgId, rootServiceId, envId, new Date(startedAt - windowMs), new Date(startedAt), limit],
  };
}

/** The rows of candidatesStatement as core reads them; a broken instant is passed on as NaN (core skips that deploy). */
export function toCandidates(rows: readonly Readonly<Record<string, unknown>>[]): DeployCandidates {
  const related = new Set<string>();
  const deploys: Deploy[] = [];
  for (const row of rows) {
    const serviceId = row['service_id'];
    if (typeof serviceId !== 'string') continue;
    if (row['part'] === 'r') related.add(serviceId);
    else if (row['part'] === 'd' && typeof row['id'] === 'string' && typeof row['env_id'] === 'string' && typeof row['version'] === 'string') {
      deploys.push({ id: row['id'], envId: row['env_id'], serviceId, version: row['version'], at: ms(row['at']) ?? Number.NaN });
    }
  }
  return { related, deploys };
}
