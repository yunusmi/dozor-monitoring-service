// The incidents, grouped alerts and pages of a period, and the names they mention. The tables of T-023 (incidents, incident_alerts) have no
// model in ApiModels yet and incident_pages (T-380) is read with them, so these are raw statements in the scope of the request (sql-guard of
// @dozor/database), with app.org_id set and `org_id = $1` said again; environments, checks, services and people go through their models
// in the same transaction.
import type { TenantScope } from '@dozor/database/client';
import type { ApiModels } from '../../app/index.ts';

export type Tenant = TenantScope<ApiModels>;

export interface IncidentRow {
  readonly id: string;
  readonly rootCheckId: string | null;
  readonly severity: 'warning' | 'critical';
  readonly startedAt: Date;
  readonly ackedAt: Date | null;
  readonly ackedBy: string | null;
  readonly resolvedAt: Date | null;
  readonly maintenance: boolean;
}

export interface AlertRow {
  readonly checkId: string;
  readonly firstAt: Date;
  /** The alert went into an incident that was grouped into another one, or was raised during maintenance. */
  readonly suppressed: boolean;
}

/** A person paged about an incident (T-380, incident_pages written by the notifier's fan-out): one row per person and message. */
export interface PageRow {
  readonly userId: string;
  readonly incidentId: string;
  readonly at: Date;
}

export interface PeriodQuery {
  readonly fromMs: number;
  readonly toMs: number;
  /** null: every environment; otherwise only incidents of these. */
  readonly envIds: readonly string[] | null;
  /** At most this many rows. */
  readonly limit: number;
}

export interface AnalyticsStore {
  /** Incidents started in [from, to) that stand on their own (not grouped into another one). */
  incidents(t: Tenant, q: PeriodQuery): Promise<IncidentRow[]>;
  /** Grouped alerts (one row of incident_alerts each) first seen in [from, to). */
  alerts(t: Tenant, q: PeriodQuery): Promise<AlertRow[]>;
  /**
   * Pages (who was paged, T-380) of [from, to), of the incidents of the environments asked for, archived ones left out like the incidents;
   * a page of an incident grouped into another one counts (the person was called).
   */
  pages(t: Tenant, q: PeriodQuery): Promise<PageRow[]>;
  /** The existing environments of the company that are not archived. */
  companyEnvIds(t: Tenant): Promise<string[]>;
  /** "<service> · <kind>" of each check among `ids` that exists. */
  checkNames(t: Tenant, ids: readonly string[]): Promise<Map<string, string>>;
  /** The name of each person among `ids` who is a member and has one. */
  userNames(t: Tenant, ids: readonly string[]): Promise<Map<string, string>>;
}

class StoredDataError extends Error {
  override readonly name = 'StoredDataError';
}

const isDate = (value: unknown): value is Date => value instanceof Date && !Number.isNaN(value.getTime());
const optionalDate = (value: unknown): Date | null => {
  if (value === null) return null;
  if (!isDate(value)) throw new StoredDataError('a time of an unexpected shape');
  return value;
};

function incidentOf(row: Record<string, unknown>): IncidentRow {
  const { id, root_check_id: rootCheckId, severity, started_at: startedAt, acked_by: ackedBy, maintenance } = row;
  if (
    typeof id !== 'string' ||
    (rootCheckId !== null && typeof rootCheckId !== 'string') ||
    (severity !== 'warning' && severity !== 'critical') ||
    !isDate(startedAt) ||
    (ackedBy !== null && typeof ackedBy !== 'string') ||
    typeof maintenance !== 'boolean'
  ) {
    throw new StoredDataError('incidents: a row of an unexpected shape');
  }
  return { id, rootCheckId, severity, startedAt, ackedAt: optionalDate(row['acked_at']), ackedBy, resolvedAt: optionalDate(row['resolved_at']), maintenance };
}

function alertOf(row: Record<string, unknown>): AlertRow {
  const { check_id: checkId, first_at: firstAt, suppressed } = row;
  if (typeof checkId !== 'string' || !isDate(firstAt) || typeof suppressed !== 'boolean') throw new StoredDataError('incident_alerts: a row of an unexpected shape');
  return { checkId, firstAt, suppressed };
}

function pageOf(row: Record<string, unknown>): PageRow {
  const { user_id: userId, incident_id: incidentId, at } = row;
  if (typeof userId !== 'string' || typeof incidentId !== 'string' || !isDate(at)) throw new StoredDataError('incident_pages: a row of an unexpected shape');
  return { userId, incidentId, at };
}

/**
 * Incidents of an archived environment count for nobody (Q-65, T-177), an unlimited caller included: the archive resolved them, and
 * the environment is hidden until it is restored.
 */
export const NOT_ARCHIVED = ' AND NOT EXISTS (SELECT 1 FROM environments AS e WHERE e.org_id = i.org_id AND e.id = i.env_id AND e.archived_at IS NOT NULL)';

function params(t: Tenant, q: PeriodQuery): { values: unknown[]; env: string } {
  const values: unknown[] = [t.orgId, new Date(q.fromMs), new Date(q.toMs), q.limit];
  if (q.envIds === null) return { values, env: NOT_ARCHIVED };
  values.push([...q.envIds]);
  return { values, env: ` AND i.env_id = ANY ($${values.length}::uuid[])${NOT_ARCHIVED}` };
}

/** Names are cut to the bounds of the contract. */
const cut = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

export const sqlAnalyticsStore: AnalyticsStore = {
  async incidents(t, q) {
    const { values, env } = params(t, q);
    const rows = await t.query(
      `SELECT i.id, i.root_check_id, i.severity, i.started_at, i.acked_at, i.acked_by, i.resolved_at, i.maintenance FROM incidents AS i
        WHERE i.org_id = $1 AND i.started_at >= $2 AND i.started_at < $3 AND i.grouped_into IS NULL${env}
        ORDER BY i.started_at, i.id LIMIT $4`,
      values,
    );
    return rows.map(incidentOf);
  },

  async alerts(t, q) {
    const { values, env } = params(t, q);
    const rows = await t.query(
      `SELECT a.check_id, a.first_at, (i.grouped_into IS NOT NULL OR i.maintenance) AS suppressed
         FROM incident_alerts AS a JOIN incidents AS i ON i.org_id = a.org_id AND i.id = a.incident_id
        WHERE a.org_id = $1 AND a.first_at >= $2 AND a.first_at < $3${env}
        ORDER BY a.first_at, a.incident_id, a.check_id LIMIT $4`,
      values,
    );
    return rows.map(alertOf);
  },

  async pages(t, q) {
    const { values, env } = params(t, q);
    const rows = await t.query(
      `SELECT p.user_id, p.incident_id, p.at
         FROM incident_pages AS p JOIN incidents AS i ON i.org_id = p.org_id AND i.id = p.incident_id
        WHERE p.org_id = $1 AND p.at >= $2 AND p.at < $3${env}
        ORDER BY p.at, p.user_id, p.message_id LIMIT $4`,
      values,
    );
    return rows.map(pageOf);
  },

  async companyEnvIds(t) {
    const rows = await t.models.Environment.findAll({ attributes: ['id'], where: { archivedAt: null }, transaction: t.transaction });
    return rows.map((row) => row.id);
  },

  async checkNames(t, ids) {
    const names = new Map<string, string>();
    if (ids.length === 0) return names;
    const checks = await t.models.Check.findAll({ where: { id: [...ids] }, attributes: ['id', 'serviceId', 'kind'], transaction: t.transaction });
    const serviceIds = [...new Set(checks.map((c) => c.serviceId))];
    const services = serviceIds.length === 0 ? [] : await t.models.Service.findAll({ where: { id: serviceIds }, attributes: ['id', 'name'], transaction: t.transaction });
    const serviceName = new Map(services.map((s) => [s.id, s.name]));
    for (const check of checks) names.set(check.id, cut(`${serviceName.get(check.serviceId) ?? '?'} · ${check.kind}`, 300));
    return names;
  },

  async userNames(t, ids) {
    const names = new Map<string, string>();
    if (ids.length === 0) return names;
    // Only members of the company: the policy of users shows those, and the membership is asked as well.
    const members = await t.models.Membership.findAll({ where: { userId: [...ids] }, attributes: ['userId'], transaction: t.transaction });
    if (members.length === 0) return names;
    const users = await t.models.User.findAll({ where: { id: members.map((m) => m.userId) }, attributes: ['id', 'name'], transaction: t.transaction });
    for (const user of users) if (typeof user.name === 'string' && user.name !== '') names.set(user.id, cut(user.name, 200));
    return names;
  },
};
