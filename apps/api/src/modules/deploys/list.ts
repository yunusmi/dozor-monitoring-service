// What the service screen reads (K5, K3): the deploys of a service with the first incident after each, and metrics from check results.
// Pure shaping here; the handlers (module.ts) read, this file turns rows into the answer of the contract.

const TITLE_MAX = 200;

// Control and format characters (also line breaks) are not allowed in a contract text.
const UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/** "INC-147 · title", cleaned and cut to the contract. */
export function incidentTitle(incident: { readonly number?: number | undefined; readonly title?: string | undefined }): string {
  const number = incident.number === undefined ? '' : `INC-${String(incident.number)}`;
  const title = (incident.title ?? '').replace(UNSAFE, ' ').replace(/\s+/g, ' ').trim();
  const joined = number === '' ? title : title === '' ? number : `${number} · ${title}`;
  const chars = [...joined];
  return (chars.length <= TITLE_MAX ? joined : chars.slice(0, TITLE_MAX).join('').trimEnd()) || 'INC';
}

/**
 * The first incident of the service after each deploy of a page, in ONE statement: a lateral join takes, per deploy, the earliest
 * incident of the same service and environment that started in [deploy.at, deploy.at + 24 h]. The rows of the page are given by id.
 */
export const FIRST_INCIDENTS_SQL = `SELECT d.id AS deploy_id, d.at AS deploy_at, i.number, i.title, i.started_at
   FROM deploys AS d
   LEFT JOIN LATERAL (
     SELECT n.number, n.title, n.started_at FROM incidents AS n
      WHERE n.org_id = $1 AND n.root_service_id = d.service_id AND n.env_id = d.env_id
        AND n.started_at >= d.at AND n.started_at <= d.at + make_interval(secs => $3)
      ORDER BY n.started_at, n.id LIMIT 1
   ) AS i ON true
  WHERE d.org_id = $1 AND d.id = ANY ($2::uuid[])`;

/** `first_incident` of each deploy from the rows of `FIRST_INCIDENTS_SQL` (a deploy without a row, or without an incident: null). */
export function firstIncidentsOf(rows: readonly Record<string, unknown>[]): ReadonlyMap<string, { title: string; after_s: number }> {
  const found = new Map<string, { title: string; after_s: number }>();
  for (const row of rows) {
    const [id, at, started, number, title] = [row['deploy_id'], row['deploy_at'], row['started_at'], row['number'], row['title']];
    if (typeof id !== 'string' || !(at instanceof Date) || !(started instanceof Date)) continue;
    found.set(id, { title: incidentTitle({ number: typeof number === 'number' ? number : undefined, title: typeof title === 'string' ? title : undefined }), after_s: Math.max(0, Math.floor((started.getTime() - at.getTime()) / 1000)) });
  }
  return found;
}
