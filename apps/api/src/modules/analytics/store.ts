// The incidents and grouped alerts of a period. The tables of T-023 (incidents, incident_alerts) have no model in ApiModels yet, so
// these are raw statements in the scope of the request (sql-guard of @dozor/database), with app.org_id set and `org_id = $1` said again.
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

function params(t: Tenant, q: PeriodQuery): { values: unknown[]; env: string } {
  const values: unknown[] = [t.orgId, new Date(q.fromMs), new Date(q.toMs), q.limit];
  if (q.envIds === null) return { values, env: '' };
  values.push([...q.envIds]);
  return { values, env: ` AND i.env_id = ANY ($${values.length}::uuid[])` };
}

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
};
