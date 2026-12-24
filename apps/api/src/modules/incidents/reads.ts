// The reading statements: the list of incidents, one incident, its timeline and its alerts. Keyset pages by (instant, id) at millisecond
// precision (the cursor of app/pagination.ts holds milliseconds; the database keeps microseconds, so the order and the page condition
// both use date_trunc('milliseconds', ...) and no row is lost between two pages).
import { decodeCursor, encodeCursor, ApiError } from '../../app/index.ts';
import type { Query } from './escalate.ts';
import { type Row, VIEW_COLUMNS } from './rows.ts';

export interface ListFilters {
  readonly status?: string;
  readonly env?: string;
  readonly service?: string;
  /** INTERIM (reported with T-055): the contract has `assignee` without a definition; it is matched against acked_by. */
  readonly assignee?: string;
  readonly from?: string;
  /** null: every environment; else only incidents of these environments (viewScope). */
  readonly envIds: readonly string[] | null;
  /**
   * T-471 (access.ts sightOf): with a limited `envIds`, also the incidents `userId` was paged about (incident_pages, due by `dueBy`; null:
   * any recorded page) whose environment is one of `envIds` here, the live environments of the company. null: nobody.
   */
  readonly alerted: { readonly userId: string; readonly dueBy: Date | null; readonly envIds: readonly string[] } | null;
  readonly cursor?: string;
  readonly limit: number;
}

const MS_STARTED = "date_trunc('milliseconds', started_at)";
const MS_AT = "date_trunc('milliseconds', e.at)";

/** Newest first by (started_at, id). Returns at most `limit` rows and the cursor of the next page. */
export async function listIncidents(query: Query, orgId: string, f: ListFilters): Promise<{ rows: Row[]; next: string | null }> {
  const values: unknown[] = [orgId];
  const param = (value: unknown): string => {
    values.push(value);
    return `$${values.length}`;
  };
  const where = ['org_id = $1'];
  if (f.envIds !== null) {
    // As objectView: the environment in scope, and (for an incident of a service that still exists) one of that service's environments.
    const seen = `env_id = ANY (${param([...f.envIds])}::uuid[])
      AND (root_service_id IS NULL
      OR NOT EXISTS (SELECT 1 FROM services s WHERE s.org_id = incidents.org_id AND s.id = incidents.root_service_id)
      OR EXISTS (SELECT 1 FROM service_envs se WHERE se.org_id = incidents.org_id AND se.service_id = incidents.root_service_id AND se.env_id = incidents.env_id))`;
    if (f.alerted === null) where.push(`(${seen})`);
    else {
      // As sightOf: a page of the person about the incident (incident_pages_incident_idx), on a live environment.
      const due = f.alerted.dueBy === null ? '' : ` AND p.at <= ${param(f.alerted.dueBy)}::timestamptz`;
      const paged = `env_id = ANY (${param([...f.alerted.envIds])}::uuid[])
      AND EXISTS (SELECT 1 FROM incident_pages p WHERE p.org_id = incidents.org_id AND p.incident_id = incidents.id AND p.user_id = ${param(f.alerted.userId)}::uuid${due})`;
      where.push(`((${seen}) OR (${paged}))`);
    }
  }
  if (f.status !== undefined) where.push(`status = ${param(f.status)}`);
  if (f.env !== undefined) where.push(`env_id = ${param(f.env.toLowerCase())}`);
  if (f.service !== undefined) where.push(`root_service_id = ${param(f.service.toLowerCase())}`);
  if (f.assignee !== undefined) where.push(`acked_by = ${param(f.assignee.toLowerCase())}`);
  if (f.from !== undefined) where.push(`started_at >= ${param(new Date(f.from))}`);
  const cursor = decodeCursor(f.cursor);
  if (cursor !== undefined) where.push(`(${MS_STARTED}, id) < (${param(cursor.at)}, ${param(cursor.id)}::uuid)`);
  const rows = await query(
    `SELECT ${VIEW_COLUMNS}, ${MS_STARTED} AS key_at FROM incidents WHERE ${where.join(' AND ')}
      ORDER BY ${MS_STARTED} DESC, id DESC LIMIT ${param(f.limit + 1)}`,
    values,
  );
  return page(rows, f.limit, 'key_at');
}

function page(rows: Row[], limit: number, key: string): { rows: Row[]; next: string | null } {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  const at = last?.[key];
  const next = rows.length > limit && last !== undefined && at instanceof Date ? encodeCursor({ at, id: String(last['id']) }) : null;
  return { rows: items, next };
}

/** One incident as the API answers it. */
export async function readIncident(query: Query, orgId: string, id: string): Promise<Row | null> {
  const rows = await query(`SELECT ${VIEW_COLUMNS} FROM incidents WHERE org_id = $1 AND id = $2`, [orgId, id]);
  return rows[0] ?? null;
}

/**
 * The timeline, oldest first. incident_events is append only: a later possible_deploy note (T-154) carries `supersedes` and the older
 * one stays, so only the NEWEST possible_deploy note of the incident by (at, id) is shown; every other note and event as stored.
 */
export async function readEvents(query: Query, orgId: string, incidentId: string, cursorText: string | undefined, limit: number): Promise<{ rows: Row[]; next: string | null }> {
  let cursor;
  try {
    cursor = decodeCursor(cursorText);
  } catch (error) {
    if (error instanceof ApiError) throw new ApiError('validation_failed', 'the cursor is not valid', { field: 'query.events_cursor' });
    throw error;
  }
  const values: unknown[] = [orgId, incidentId, limit + 1];
  const after = cursor === undefined ? '' : ` AND (${MS_AT}, e.id) > ($4, $5::uuid)`;
  if (cursor !== undefined) values.push(cursor.at, cursor.id);
  const rows = await query(
    `SELECT e.id, e.at, e.type, e.actor_id, e.data, ${MS_AT} AS key_at FROM incident_events e
      WHERE e.org_id = $1 AND e.incident_id = $2
        AND (e.type <> 'note' OR (e.data ->> 'kind') IS DISTINCT FROM 'possible_deploy' OR NOT EXISTS (
              SELECT 1 FROM incident_events n
               WHERE n.org_id = e.org_id AND n.incident_id = e.incident_id AND n.type = 'note' AND n.data ->> 'kind' = 'possible_deploy'
                 AND (n.at, n.id) > (e.at, e.id)))${after}
      ORDER BY ${MS_AT}, e.id LIMIT $3`,
    values,
  );
  return page(rows, limit, 'key_at');
}

/** The alerts of an incident (grouped per check), oldest first; the contract bounds them. */
export async function readAlerts(query: Query, orgId: string, incidentId: string, max: number): Promise<Row[]> {
  return query('SELECT check_id, first_at, last_at, count FROM incident_alerts WHERE org_id = $1 AND incident_id = $2 ORDER BY first_at, check_id LIMIT $3', [orgId, incidentId, max]);
}
