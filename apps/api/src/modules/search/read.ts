// The reads of GET /search (T-393), in the transaction of the request under the RLS of the company (every statement also names org_id).
// Each one is bounded: services and schedules by the limit of their kind (with one row more, to know that there are more); incidents
// within the newest INCIDENT_SCAN of the company (index incidents_started_idx) plus the incident whose number is typed (the unique
// (org_id, number) index); checks within the newest CHECK_SCAN (a check has no name: its label is made from its config and matched
// here, as the lists show it). No new index: a substring of a name is matched by `strpos(lower(...))` over the rows of one company.
import { INCIDENT_STATUSES } from '@dozor/contracts/common';
import { isUuid } from '@dozor/database/client';
import { FoundationError } from '../../app/index.ts';
import type { StoredCheck } from '../checks/store.ts';
import type { Tenant } from '../services/store.ts';

/** Incidents searched by title: the newest of the company (open or not). Older ones are found by their number only. */
export const INCIDENT_SCAN = 5000;
/** Checks whose label is matched: the newest of the company. */
export const CHECK_SCAN = 5000;

const text = (value: unknown, what: string): string => {
  if (typeof value !== 'string' || value === '') throw new FoundationError(`search: ${what} is not text`);
  return value;
};
const id = (value: unknown, what: string): string => {
  if (typeof value !== 'string' || !isUuid(value)) throw new FoundationError(`search: ${what} is not an id`);
  return value.toLowerCase();
};

export interface Named {
  readonly id: string;
  readonly label: string;
}

/**
 * Where an object of an environment may be found. `null`: anywhere (a caller of every environment who asked for none); a list: only
 * objects that lie in one of these (the caller's scope, or the one asked for). An empty list finds nothing.
 */
export type EnvFilter = readonly string[] | null;

/** A name that starts with the text ($2) first, then by the name without regard to case, then by id (as `byMatch` of match.ts). */
const orderByMatch = (name: string, key: string): string => `strpos(lower(${name}), lower($2)) = 1 DESC, lower(${name}), ${key}`;

/** Services whose name contains the text, best first, at most `take`. */
export async function readServices(tenant: Tenant, needle: string, take: number, envs: EnvFilter): Promise<Named[]> {
  if (envs !== null && envs.length === 0) return [];
  const values: unknown[] = [tenant.orgId, needle, take];
  let where = '';
  if (envs !== null) {
    values.push([...envs]);
    where = ' AND EXISTS (SELECT 1 FROM public.service_envs se WHERE se.org_id = s.org_id AND se.service_id = s.id AND se.env_id = ANY ($4::uuid[]))';
  }
  const rows = await tenant.query(
    `SELECT s.id::text AS id, s.name FROM public.services s
      WHERE s.org_id = $1 AND strpos(lower(s.name), lower($2)) > 0${where}
      ORDER BY ${orderByMatch('s.name', 's.id')} LIMIT $3`,
    values,
  );
  return rows.map((row) => ({ id: id(row['id'], 'a service id'), label: text(row['name'], 'a service name') }));
}

/** Every environment of these services (all rows of service_envs, also a switched off one), by service. */
export async function readServiceEnvs(tenant: Tenant, serviceIds: readonly string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>(serviceIds.map((s) => [s, []]));
  if (serviceIds.length === 0) return out;
  const rows = await tenant.query(
    'SELECT service_id::text AS service_id, env_id::text AS env_id FROM public.service_envs WHERE org_id = $1 AND service_id = ANY ($2::uuid[])',
    [tenant.orgId, [...serviceIds]],
  );
  for (const row of rows) out.get(id(row['service_id'], 'a service id'))?.push(id(row['env_id'], 'an environment id'));
  return out;
}

/** Names of these services, by id. */
export async function readServiceNames(tenant: Tenant, serviceIds: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (serviceIds.length === 0) return out;
  const rows = await tenant.query('SELECT id::text AS id, name FROM public.services WHERE org_id = $1 AND id = ANY ($2::uuid[])', [tenant.orgId, [...serviceIds]]);
  for (const row of rows) out.set(id(row['id'], 'a service id'), text(row['name'], 'a service name'));
  return out;
}

export interface FoundIncident {
  readonly id: string;
  readonly number: number;
  readonly envId: string;
  readonly status: (typeof INCIDENT_STATUSES)[number];
  readonly title: string;
}

/**
 * Who may see an incident, as GET /incidents decides it (incidents/reads.ts): for a limited caller the environment of the incident is in
 * scope and, for an incident of a service that still exists, the service is in that environment. `env`: only that environment.
 */
function incidentWhere(values: unknown[], scope: readonly string[] | null, env: string | null): string {
  const param = (value: unknown): string => {
    values.push(value);
    return `$${values.length}`;
  };
  const where: string[] = [];
  if (scope !== null) {
    where.push(`i.env_id = ANY (${param([...scope])}::uuid[])`);
    where.push(`(i.root_service_id IS NULL
      OR NOT EXISTS (SELECT 1 FROM public.services s WHERE s.org_id = i.org_id AND s.id = i.root_service_id)
      OR EXISTS (SELECT 1 FROM public.service_envs se WHERE se.org_id = i.org_id AND se.service_id = i.root_service_id AND se.env_id = i.env_id))`);
  }
  if (env !== null) where.push(`i.env_id = ${param(env)}::uuid`);
  return where.map((w) => ` AND ${w}`).join('');
}

function incidentOf(row: Record<string, unknown>): FoundIncident {
  const raw = row['number'];
  const number = typeof raw === 'number' ? raw : Number.NaN;
  if (!Number.isSafeInteger(number) || number < 1) throw new FoundationError('search: an incident number is not a number');
  const found = INCIDENT_STATUSES.find((s) => s === row['status']);
  if (found === undefined) throw new FoundationError('search: an incident status is unknown');
  return { id: id(row['id'], 'an incident id'), number, envId: id(row['env_id'], 'an environment id'), status: found, title: text(row['title'], 'an incident title') };
}

const INCIDENT_COLUMNS = 'i.id::text AS id, i.number, i.env_id::text AS env_id, i.status, i.title';

/**
 * Incidents whose title contains the text, among the `scan` (INCIDENT_SCAN) newest of the company: open ones first, then the newest, at most
 * `take`. `windowFull`: the company has older incidents, which were not searched by title.
 */
export async function readIncidents(
  tenant: Tenant,
  needle: string,
  take: number,
  scope: readonly string[] | null,
  env: string | null,
  scan: number = INCIDENT_SCAN,
): Promise<{ rows: FoundIncident[]; windowFull: boolean }> {
  // The started_at of the first incident outside the window, as text (a Date would lose the microseconds): null when there is none.
  const [edge] = await tenant.query(
    'SELECT (SELECT started_at::text FROM public.incidents WHERE org_id = $1 ORDER BY started_at DESC LIMIT 1 OFFSET $2) AS beyond',
    [tenant.orgId, scan],
  );
  const beyond = edge?.['beyond'];
  if (beyond !== null && beyond !== undefined && typeof beyond !== 'string') throw new FoundationError('search: the edge of the window is not a time');
  const since = typeof beyond === 'string' ? beyond : null;
  const values: unknown[] = [tenant.orgId, needle, since, take];
  const rows = await tenant.query(
    `SELECT ${INCIDENT_COLUMNS} FROM public.incidents i
      WHERE i.org_id = $1 AND strpos(lower(i.title), lower($2)) > 0 AND ($3::timestamptz IS NULL OR i.started_at > $3::timestamptz)${incidentWhere(values, scope, env)}
      ORDER BY (i.status <> 'resolved') DESC, i.started_at DESC, i.id DESC LIMIT $4`,
    values,
  );
  return { rows: rows.map(incidentOf), windowFull: since !== null };
}

/** The incident of this number, if the caller sees it (any age). */
export async function readIncidentByNumber(tenant: Tenant, number: number, scope: readonly string[] | null, env: string | null): Promise<FoundIncident | null> {
  const values: unknown[] = [tenant.orgId, number];
  const [row] = await tenant.query(`SELECT ${INCIDENT_COLUMNS} FROM public.incidents i WHERE i.org_id = $1 AND i.number = $2::integer${incidentWhere(values, scope, env)}`, values);
  return row === undefined ? null : incidentOf(row);
}

export type ScannedCheck = Pick<StoredCheck, 'id' | 'serviceId' | 'kind' | 'config' | 'envIds'>;

/** The `scan` (CHECK_SCAN) newest checks of the company with what their label and their visibility need. `windowFull`: there are older ones. */
export async function readChecks(tenant: Tenant, scan: number = CHECK_SCAN): Promise<{ rows: ScannedCheck[]; windowFull: boolean }> {
  const { models, transaction } = tenant;
  const rows = await models.Check.findAll({
    attributes: ['id', 'serviceId', 'kind', 'config', 'envIds'],
    order: [['createdAt', 'DESC'], ['id', 'DESC']],
    limit: scan + 1,
    transaction,
  });
  const checks = rows.slice(0, scan).map((row) => ({
    id: id(row.id, 'a check id'),
    serviceId: id(row.serviceId, 'a service id'),
    kind: row.kind,
    config: row.config,
    envIds: row.envIds === null ? null : row.envIds.map((env) => id(env, 'an environment id')),
  }));
  return { rows: checks, windowFull: rows.length > scan };
}

/** Schedules whose name contains the text, best first, at most `take`. */
export async function readSchedules(tenant: Tenant, needle: string, take: number): Promise<Named[]> {
  const rows = await tenant.query(
    `SELECT id::text AS id, name FROM public.schedules
      WHERE org_id = $1 AND strpos(lower(name), lower($2)) > 0
      ORDER BY ${orderByMatch('name', 'id')} LIMIT $3`,
    [tenant.orgId, needle, take],
  );
  return rows.map((row) => ({ id: id(row['id'], 'a schedule id'), label: text(row['name'], 'a schedule name') }));
}
