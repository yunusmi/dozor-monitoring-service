// The operator area (T-197; Q-98, Q-24): the registry of operators, their audit log, the abuse flags of companies and the sign-up addresses,
// plus the aggregate functions of dozor_stats (stats.ts). See README.md of the package, "The operator area".
import { isIP } from 'node:net';
import { type CreationOptional, DataTypes, type InferAttributes, type InferCreationAttributes, Model, type Sequelize } from 'sequelize';
import { DbError } from '../../client/errors.ts';
import { bytes, filled, id, jsonOrNull, type JsonObject, text, textOrNull, timeOrNull, uuid, uuidOrNull, uuidPk } from '../core/columns.ts';
import type { SignupFlag } from './values.ts';

export function defineOperator(sequelize: Sequelize) {
  /**
   * An operator of the installation (Q-24), not a user of any company. The credential (`dz_op_...`, T-198) is stored as its SHA-256 only;
   * looked up by `operatorDatabase.lookup(hash, ...)`, read and written in `operatorDatabase.operator(id, ...)`. No DELETE: disable it.
   */
  class Operator extends Model<InferAttributes<Operator>, InferCreationAttributes<Operator>> {
    declare id: CreationOptional<string>;
    declare name: string;
    declare credentialHash: Buffer;
    declare createdAt: CreationOptional<Date>;
    declare disabledAt: CreationOptional<Date | null>;
  }
  Operator.init(
    { id: id(), name: text('name'), credentialHash: bytes('credential_hash'), createdAt: filled('created_at'), disabledAt: timeOrNull('disabled_at') },
    { sequelize, tableName: 'operators' },
  );
  return Operator;
}

export function defineOperatorAuditLog(sequelize: Sequelize) {
  /** Every action of an operator, append only (the database refuses UPDATE, DELETE and TRUNCATE). `operatorId` is the acting operator. */
  class OperatorAuditLog extends Model<InferAttributes<OperatorAuditLog>, InferCreationAttributes<OperatorAuditLog>> {
    declare id: CreationOptional<string>;
    declare operatorId: string;
    declare action: string;
    declare objectType: string;
    declare objectId: CreationOptional<string | null>;
    /** The company the action concerns, when there is one; no foreign key, the entry outlives the company. */
    declare orgId: CreationOptional<string | null>;
    declare diff: CreationOptional<JsonObject | null>;
    declare at: CreationOptional<Date>;
  }
  OperatorAuditLog.init(
    {
      id: id(),
      operatorId: uuid('operator_id'),
      action: text('action'),
      objectType: text('object_type'),
      objectId: textOrNull('object_id'),
      orgId: uuidOrNull('org_id'),
      diff: jsonOrNull('diff'),
      at: filled('at'),
    },
    { sequelize, tableName: 'operator_audit_log' },
  );
  return OperatorAuditLog;
}

export function defineAbuseFlag(sequelize: Sequelize) {
  /** One flag of a company (BUSINESS_LOGIC 12), a mark and never a block; cleared by an operator (both columns or none). */
  class AbuseFlag extends Model<InferAttributes<AbuseFlag>, InferCreationAttributes<AbuseFlag>> {
    declare orgId: string;
    declare flag: SignupFlag;
    declare createdAt: CreationOptional<Date>;
    declare clearedAt: CreationOptional<Date | null>;
    declare clearedBy: CreationOptional<string | null>;
  }
  AbuseFlag.init(
    {
      orgId: uuidPk('org_id'),
      flag: { ...text('flag'), primaryKey: true },
      createdAt: filled('created_at'),
      clearedAt: timeOrNull('cleared_at'),
      clearedBy: uuidOrNull('cleared_by'),
    },
    { sequelize, tableName: 'abuse_flags' },
  );
  return AbuseFlag;
}

export function defineOrgSignup(sequelize: Sequelize) {
  /**
   * The address a company was created from (Q-98). dozor_app may only INSERT it and never read it: `Model.create` asks for the row back
   * (RETURNING) and is refused, use `recordSignup`. Read by the aggregates of dozor_stats; deleted after 90 days (`deleteExpiredSignups`).
   */
  class OrgSignup extends Model<InferAttributes<OrgSignup>, InferCreationAttributes<OrgSignup>> {
    declare orgId: string;
    declare ip: string;
    declare createdAt: CreationOptional<Date>;
  }
  OrgSignup.init(
    { orgId: uuidPk('org_id'), ip: { type: DataTypes.INET, field: 'ip', allowNull: false }, createdAt: filled('created_at') },
    { sequelize, tableName: 'org_signups' },
  );
  return OrgSignup;
}

/** The models of the operator area, a new set of classes per Sequelize instance. */
export function defineOperatorModels(sequelize: Sequelize) {
  return {
    Operator: defineOperator(sequelize),
    OperatorAuditLog: defineOperatorAuditLog(sequelize),
    AbuseFlag: defineAbuseFlag(sequelize),
    OrgSignup: defineOrgSignup(sequelize),
  };
}
export type OperatorModels = ReturnType<typeof defineOperatorModels>;

interface QueryScope {
  readonly query: (sql: string, values?: readonly unknown[]) => Promise<Record<string, unknown>[]>;
}

/** Days a sign-up address is kept (Q-98): the trigger org_signups_delete_expired_only refuses the janitor a younger row. */
export const SIGNUP_ADDRESS_DAYS = 90;
const MAX_JANITOR_BATCH = 10_000;

/**
 * The form of an address that is stored: an IPv4-mapped IPv6 address as IPv4 (the CHECK refuses the mapped form, so one address never has
 * two keys). Null for anything that is not one address: the caller then writes no row (an unknown address is not grouped, abuse.ts).
 */
export function signupAddress(remote: unknown): string | null {
  if (typeof remote !== 'string' || remote.length > 64) return null;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(remote)?.[1];
  const address = mapped ?? remote;
  return isIP(address) === 0 ? null : address;
}

/**
 * Records the address a company was created from, in the scope of that company (`db.tenant(orgId, ...)`, the transaction that creates it).
 * The row is never read back by the app. An address that is not one (`signupAddress` null) is refused with `invalid_value`: decide before.
 */
export async function recordSignup(scope: QueryScope & { readonly orgId: string }, remote: string): Promise<void> {
  const address = signupAddress(remote);
  if (address === null) throw new DbError('invalid_value');
  await scope.query('INSERT INTO org_signups (org_id, ip) VALUES ($1, $2::inet)', [scope.orgId, address]);
}

/**
 * The janitor (dozor_system, `system.system(...)`): deletes at most `limit` sign-up addresses older than 90 days, oldest first, along
 * org_signups_created_idx, and returns how many. The database refuses it a younger row whatever this statement says.
 */
export async function deleteExpiredSignups(scope: QueryScope, limit: number): Promise<number> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_JANITOR_BATCH) throw new DbError('invalid_value');
  const rows = await scope.query(
    `WITH gone AS (DELETE FROM org_signups WHERE org_id IN (
       SELECT org_id FROM org_signups WHERE created_at < now() - make_interval(days => $1) ORDER BY created_at LIMIT $2) RETURNING org_id)
     SELECT count(*)::int AS n FROM gone`,
    [SIGNUP_ADDRESS_DAYS, limit],
  );
  const n = rows[0]?.n;
  if (typeof n !== 'number') throw new DbError('unknown');
  return n;
}

export * from './stats.ts';
export * from './values.ts';
export { STATS_FUNCTIONS, STATS_READS } from './access.ts';
