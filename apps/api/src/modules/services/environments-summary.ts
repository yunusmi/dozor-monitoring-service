// S1 (T-350): what lives in each environment of `GET /environments`, counted in ONE statement for the environments of the list
// (at most LIMITS.environments ids, one row each, three counts from indexes: service_envs (org, env), checks (org, service), incidents
// (org, env)). The list decides which environments there are (live ones, archived_at IS NULL, T-177/T-296); the summary is counted for
// exactly those ids in the same transaction, so an environment archived between the two statements still gets its row, and an id the
// statement does not answer is a defect, never a zero.
//   services        services with an entry for the environment (also one switched off there);
//   checks          checks of those services that run in it: their own list names it, or is null (every environment of the service);
//   open_incidents  incidents of the environment that are not resolved (also those grouped into another one).
import type { EnvironmentSummary } from '@dozor/contracts/environments';
import type { z } from 'zod';
import { FoundationError } from '../../app/index.ts';
import type { Tenant } from './store.ts';

export type Summary = z.output<typeof EnvironmentSummary>;

const SUMMARY_SQL = `
  SELECT e::text AS id,
         (SELECT count(*) FROM public.service_envs AS se WHERE se.org_id = $1 AND se.env_id = e) AS services,
         (SELECT count(*)
            FROM public.service_envs AS se
            JOIN public.checks AS c ON c.org_id = se.org_id AND c.service_id = se.service_id
           WHERE se.org_id = $1 AND se.env_id = e AND (c.env_ids IS NULL OR e = ANY (c.env_ids))) AS checks,
         (SELECT count(*) FROM public.incidents AS i WHERE i.org_id = $1 AND i.env_id = e AND i.status <> 'resolved') AS open_incidents
    FROM unnest($2::uuid[]) AS e`;

/** A count as pg answers it (bigint as a string): a whole non-negative number, or the data is broken. */
function countOf(value: unknown, what: string): number {
  const n = typeof value === 'string' && /^\d{1,15}$/.test(value) ? Number(value) : typeof value === 'number' ? value : Number.NaN;
  if (!Number.isSafeInteger(n) || n < 0) throw new FoundationError(`environments: the count of ${what} is not a whole number`);
  return n;
}

/** The summary of each environment id given (lower case keys); every id gets one or the call fails. */
export async function readSummaries(tenant: Tenant, envIds: readonly string[]): Promise<ReadonlyMap<string, Summary>> {
  if (envIds.length === 0) return new Map();
  const rows = await tenant.query(SUMMARY_SQL, [tenant.orgId, [...envIds]]);
  const out = new Map<string, Summary>();
  for (const row of rows) {
    const id = row['id'];
    if (typeof id !== 'string') throw new FoundationError('environments: a summary without its environment');
    out.set(id.toLowerCase(), {
      services: countOf(row['services'], 'services'),
      checks: countOf(row['checks'], 'checks'),
      open_incidents: countOf(row['open_incidents'], 'open incidents'),
    });
  }
  for (const id of envIds) {
    if (!out.has(id.toLowerCase())) throw new FoundationError('environments: an environment of the list has no summary');
  }
  return out;
}
