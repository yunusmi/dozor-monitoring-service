// Rows of checks in the transaction of the request. Locks follow backend.md: the SERVICE row first (NO KEY UPDATE, the order of the
// triggers of `checks` and of every writer of the service), then the check row (NO KEY UPDATE for a change, FOR UPDATE only for a
// deletion). A service deletion locks the service FOR UPDATE and cascades into its checks, so a check is never locked before its
// service.
import type { JsonObject } from '@dozor/database/models/core';
import type { Tenant } from '../services/store.ts';

export type { Tenant };

export type CheckKind = 'http' | 'ssl' | 'dns' | 'tcp' | 'postgres' | 'redis' | 'rabbitmq' | 'kafka' | 'k8s' | 'node' | 'heartbeat';

export interface StoredCheck {
  readonly id: string;
  readonly serviceId: string;
  readonly kind: CheckKind;
  readonly config: JsonObject;
  readonly intervalS: number;
  readonly timeoutMs: number;
  readonly severity: 'warning' | 'critical';
  readonly runFrom: readonly string[];
  /** Own environments; null: those of its service. */
  readonly envIds: readonly string[] | null;
  readonly flapN: number;
  readonly flapM: number;
  readonly minLocations: number;
  /** Envelope of the heartbeat token (purpose `heartbeat-token`); null for every other kind. */
  readonly heartbeatTokenEnc: Buffer | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/** `change`: NO KEY UPDATE; `delete`: FOR UPDATE (the row is deleted). */
export type CheckLock = 'none' | 'change' | 'delete';

const ATTRIBUTES = [
  'id',
  'serviceId',
  'kind',
  'config',
  'intervalS',
  'timeoutMs',
  'severity',
  'runFrom',
  'envIds',
  'flapN',
  'flapM',
  'minLocations',
  'heartbeatTokenEnc',
  'createdAt',
  'updatedAt',
] as const;

interface CheckRow {
  readonly id: string;
  readonly serviceId: string;
  readonly kind: CheckKind;
  readonly config: JsonObject;
  readonly intervalS: number;
  readonly timeoutMs: number;
  readonly severity: 'warning' | 'critical';
  readonly runFrom: string[];
  readonly envIds: string[] | null;
  readonly flapN: number;
  readonly flapM: number;
  readonly minLocations: number;
  readonly heartbeatTokenEnc: Buffer | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

const toStored = (row: CheckRow): StoredCheck => ({
  id: row.id,
  serviceId: row.serviceId,
  kind: row.kind,
  config: row.config,
  intervalS: row.intervalS,
  timeoutMs: row.timeoutMs,
  severity: row.severity,
  runFrom: [...row.runFrom],
  envIds: row.envIds === null ? null : [...row.envIds],
  flapN: row.flapN,
  flapM: row.flapM,
  minLocations: row.minLocations,
  heartbeatTokenEnc: row.heartbeatTokenEnc,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

function lockOf(tenant: Tenant, lock: CheckLock) {
  const { LOCK } = tenant.transaction;
  if (lock === 'none') return {};
  return { lock: lock === 'change' ? LOCK.NO_KEY_UPDATE : LOCK.UPDATE };
}

/** One check; with a lock only after its service was locked (see the top of this file). */
export async function loadCheck(tenant: Tenant, id: string, lock: CheckLock = 'none'): Promise<StoredCheck | null> {
  const { models, transaction } = tenant;
  const row = await models.Check.findOne({ where: { id }, attributes: [...ATTRIBUTES], transaction, ...lockOf(tenant, lock) });
  return row === null ? null : toStored(row);
}

/** The checks of these services, oldest first (an array is IN). */
export async function loadChecksOf(tenant: Tenant, serviceIds: readonly string[]): Promise<StoredCheck[]> {
  if (serviceIds.length === 0) return [];
  const { models, transaction } = tenant;
  const rows = await models.Check.findAll({
    where: { serviceId: [...serviceIds] },
    attributes: [...ATTRIBUTES],
    order: [['createdAt', 'ASC'], ['id', 'ASC']],
    transaction,
  });
  return rows.map(toStored);
}

export async function countChecksOf(tenant: Tenant, serviceId: string): Promise<number> {
  const { models, transaction } = tenant;
  return models.Check.count({ where: { serviceId }, transaction });
}

/** Every check of the company, oldest first, at most `limit` (the not-running list). */
export async function loadAllChecks(tenant: Tenant, limit: number): Promise<StoredCheck[]> {
  const { models, transaction } = tenant;
  const rows = await models.Check.findAll({ attributes: [...ATTRIBUTES], order: [['createdAt', 'ASC'], ['id', 'ASC']], limit, transaction });
  return rows.map(toStored);
}

export interface StoredAgent {
  readonly id: string;
  readonly status: 'online' | 'offline';
}

/** The agents of these ids that exist in the company. */
export async function loadAgents(tenant: Tenant, ids: readonly string[]): Promise<Map<string, StoredAgent>> {
  const out = new Map<string, StoredAgent>();
  if (ids.length === 0) return out;
  const { models, transaction } = tenant;
  const rows = await models.Agent.findAll({ attributes: ['id', 'status'], where: { id: [...ids] }, transaction });
  for (const row of rows) out.set(row.id, { id: row.id, status: row.status });
  return out;
}
