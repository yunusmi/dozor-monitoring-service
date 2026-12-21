// Rows of checks in the transaction of the request. Locks follow backend.md: the SERVICE row first (NO KEY UPDATE, the order of the
// triggers of `checks` and of every writer of the service), then the check row (NO KEY UPDATE for a change, FOR UPDATE only for a
// deletion). A service deletion locks the service FOR UPDATE and cascades into its checks, so a check is never locked before its
// service.
import type { JsonObject } from '@dozor/database/models/core';
import { CLOUD_REGIONS } from '@dozor/contracts/common';
import { Op } from '@dozor/database/client';
import { FoundationError } from '../../app/index.ts';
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

/** The place of a check in the order of loadAllChecks (oldest first), for the next page. */
export interface CheckCursor {
  readonly createdAt: Date;
  readonly id: string;
}

/**
 * The checks a revoke may pause (T-353): running from a cloud location, not a heartbeat, not paused. Every other check is never subject
 * to the limits of unconfirmed domains or is not counted (core checks/pause.ts), so the plan of a pause reads only these.
 */
const pauseCandidates = () => ({ kind: { [Op.ne]: 'heartbeat' }, runFrom: { [Op.overlap]: [...CLOUD_REGIONS] }, cloudPausedReason: null });

/** How many checks a revoke may pause (pauseCandidates), counted up to `limit` + 1: more than `limit` answers `limit` + 1. */
export async function countPauseCandidates(tenant: Tenant, limit: number): Promise<number> {
  const { models, transaction } = tenant;
  const rows = await models.Check.findAll({ where: pauseCandidates(), attributes: ['id'], limit: limit + 1, transaction });
  return rows.length;
}

/** The checks a revoke may pause after `after` in the order of loadAllChecks, at most `limit`: a page at a time (T-353). */
export async function loadPauseCandidatesPage(tenant: Tenant, after: CheckCursor | null, limit: number): Promise<StoredCheck[]> {
  const { models, transaction } = tenant;
  const keyset =
    after === null ? {} : { [Op.or]: [{ createdAt: { [Op.gt]: after.createdAt } }, { createdAt: after.createdAt, id: { [Op.gt]: after.id } }] };
  const where = { [Op.and]: [pauseCandidates(), keyset] };
  const rows = await models.Check.findAll({ where, attributes: [...ATTRIBUTES], order: [['createdAt', 'ASC'], ['id', 'ASC']], limit, transaction });
  return rows.map(toStored);
}

/** The checks of these ids that exist in the company, oldest first. */
export async function loadChecksByIds(tenant: Tenant, ids: readonly string[]): Promise<StoredCheck[]> {
  if (ids.length === 0) return [];
  const { models, transaction } = tenant;
  const rows = await models.Check.findAll({ where: { id: [...ids] }, attributes: [...ATTRIBUTES], order: [['createdAt', 'ASC'], ['id', 'ASC']], transaction });
  return rows.map(toStored);
}

/** Why the cloud runs of a check are paused (T-353, checks.cloud_paused_reason), and since when. */
export interface CloudPause {
  readonly reason: 'domain_revoked';
  readonly since: Date;
}

/** The checks of the company whose cloud runs are paused, by id (or only those of `ids`). */
export async function loadCloudPaused(tenant: Tenant, ids?: readonly string[]): Promise<Map<string, CloudPause>> {
  const out = new Map<string, CloudPause>();
  if (ids?.length === 0) return out;
  const { models, transaction } = tenant;
  const rows = await models.Check.findAll({
    where: { cloudPausedReason: { [Op.ne]: null }, ...(ids === undefined ? {} : { id: [...ids] }) },
    attributes: ['id', 'cloudPausedReason', 'cloudPausedAt'],
    transaction,
  });
  for (const row of rows) {
    // Both or neither (checks_cloud_paused_check): a row with only one of them is broken, not a running check.
    if (row.cloudPausedReason === null || row.cloudPausedAt === null) throw new FoundationError('a paused check without its reason or time');
    out.set(row.id, { reason: row.cloudPausedReason, since: row.cloudPausedAt });
  }
  return out;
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

/** What the reasons of `not-running` read of a service: its name and, per environment, whether it is switched on. */
export interface ReasonService {
  readonly id: string;
  readonly name: string;
  readonly envs: readonly { readonly envId: string; readonly enabled: boolean }[];
}

/**
 * The services of these ids in ONE statement, only the columns the reasons need (id, name, and env_id + enabled of service_envs):
 * no addresses, owners or dependencies. Both tables have RLS; the `org_id` of each is named again (backend.md).
 */
export async function loadServicesForReasons(tenant: Tenant, ids: readonly string[]): Promise<Map<string, ReasonService>> {
  const out = new Map<string, ReasonService>();
  if (ids.length === 0) return out;
  const rows = await tenant.query(
    `SELECT s.id, s.name, coalesce(json_agg(json_build_object('env_id', e.env_id, 'enabled', e.enabled) ORDER BY e.env_id) FILTER (WHERE e.env_id IS NOT NULL), '[]'::json) AS envs
       FROM services s LEFT JOIN service_envs e ON e.org_id = s.org_id AND e.service_id = s.id
      WHERE s.org_id = $1 AND s.id = ANY ($2::uuid[]) GROUP BY s.id, s.name`,
    [tenant.orgId, [...ids]],
  );
  for (const row of rows) {
    const envs = Array.isArray(row['envs']) ? (row['envs'] as { env_id: string; enabled: boolean }[]) : [];
    const id = String(row['id']);
    out.set(id, { id, name: String(row['name']), envs: envs.map((env) => ({ envId: String(env.env_id), enabled: env.enabled === true })) });
  }
  return out;
}
