// The operators registry as the server command changes it (T-198; Q-24, T-197 review): issue an operator, rotate or disable a credential,
// list them. This is the ONLY way an operator credential or `disabled_at` changes: the operator API has no route for it. Every action
// writes operator_audit_log in its own transaction, in the name of the acting operator, who proves it with an enabled credential of
// their own (DOZOR_OPERATOR_CREDENTIAL of cli.ts); the very first operator of an installation is issued without one, acting as itself,
// and only while the registry is empty.
// A credential is `dz_op_` and 32 random bytes (base64url); only its SHA-256 is stored, the credential is returned once to be printed.
import { randomBytes } from 'node:crypto';
import { uuidv7 } from '@dozor/database/client';
import {
  assertOperatorActive,
  credentialDigest,
  findOperatorByDigest,
  type OperatorApiDatabase,
  type OperatorApiScope,
  OperatorAuditRecorder,
} from '../../../app/index.ts';

export class RegistryError extends Error {
  override readonly name = 'RegistryError';
  constructor(
    readonly code: 'not_empty' | 'actor_needed' | 'actor_refused' | 'no_such_operator' | 'disabled' | 'last_operator' | 'invalid_name',
    message: string,
  ) {
    super(message);
  }
}

export const MAX_OPERATOR_NAME = 120;

/** A name as the database takes it (1..120 characters, not blank), without control characters (it is printed to a terminal). */
export function operatorName(value: string | undefined): string {
  if (value === undefined || value.trim() === '' || value.length > MAX_OPERATOR_NAME || [...value].some((c) => c < ' ' || c === '\u007f')) {
    throw new RegistryError('invalid_name', `the name is 1 to ${String(MAX_OPERATOR_NAME)} printable characters`);
  }
  return value;
}

export function newCredential(): string {
  return `dz_op_${randomBytes(32).toString('base64url')}`;
}

export interface Issued {
  readonly operatorId: string;
  /** Shown once; never stored. */
  readonly credential: string;
}

/** The acting operator of a command: the owner of an enabled credential. */
async function actorOf(database: OperatorApiDatabase, actorCredential: string): Promise<string> {
  let digest: Buffer;
  try {
    digest = credentialDigest(actorCredential);
  } catch {
    throw new RegistryError('actor_refused', 'DOZOR_OPERATOR_CREDENTIAL is not an operator credential');
  }
  const found = await findOperatorByDigest(database, digest);
  if (found === null || found.disabled) throw new RegistryError('actor_refused', 'DOZOR_OPERATOR_CREDENTIAL is unknown or disabled');
  return found.operatorId;
}

/** In the scope of the acting operator, read again there (one disabled meanwhile is refused). */
async function asActor<T>(database: OperatorApiDatabase, actorCredential: string, fn: (scope: OperatorApiScope, audit: OperatorAuditRecorder) => Promise<T>): Promise<T> {
  const actor = await actorOf(database, actorCredential);
  return database.operator(actor, async (scope) => {
    try {
      await assertOperatorActive(scope);
    } catch {
      throw new RegistryError('actor_refused', 'DOZOR_OPERATOR_CREDENTIAL is unknown or disabled');
    }
    return fn(scope, new OperatorAuditRecorder('operator.cli', scope));
  });
}

async function operatorCount(scope: OperatorApiScope, enabledOnly: boolean): Promise<number> {
  return scope.models.Operator.count({ ...(enabledOnly ? { where: { disabledAt: null } } : {}), transaction: scope.transaction });
}

/**
 * Issues an operator. With `actorCredential` null this is the first operator of the installation: refused (`not_empty`) once any
 * operator exists, then use the credential of an enabled operator.
 */
export async function issueOperator(database: OperatorApiDatabase, name: string, actorCredential: string | null): Promise<Issued> {
  const checkedName = operatorName(name);
  const credential = newCredential();
  const digest = credentialDigest(credential);
  const operatorId = uuidv7();
  const insert = async (scope: OperatorApiScope, audit: OperatorAuditRecorder, first: boolean): Promise<void> => {
    await scope.models.Operator.create({ id: operatorId, name: checkedName, credentialHash: digest }, { transaction: scope.transaction });
    await audit.record({ action: 'operator.issue', objectType: 'operator', objectId: operatorId, after: { id: operatorId, name: checkedName, first } });
  };
  if (actorCredential === null) {
    // The first operator acts as itself: the scope of its own new id (the policies need an operator id, the audit an existing operator).
    // Two first issues at the same moment may both pass the count (the role cannot lock the table); list and disable the extra one.
    await database.operator(operatorId, async (scope) => {
      if ((await operatorCount(scope, false)) > 0) throw new RegistryError('not_empty', 'operators exist: issue with DOZOR_OPERATOR_CREDENTIAL of an enabled operator');
      await insert(scope, new OperatorAuditRecorder('operator.cli', scope), true);
    });
  } else {
    await asActor(database, actorCredential, (scope, audit) => insert(scope, audit, false));
  }
  return { operatorId, credential };
}

/** A new credential for an enabled operator (the acting one's own too); the old one stops working at the COMMIT. */
export async function rotateOperator(database: OperatorApiDatabase, targetId: string, actorCredential: string): Promise<Issued> {
  const credential = newCredential();
  const digest = credentialDigest(credential);
  await asActor(database, actorCredential, async (scope, audit) => {
    const target = await scope.models.Operator.findOne({ where: { id: targetId }, attributes: ['id', 'disabledAt'], transaction: scope.transaction });
    if (target === null) throw new RegistryError('no_such_operator', 'no operator with this id');
    if (target.disabledAt !== null) throw new RegistryError('disabled', 'the operator is disabled; issue a new one instead');
    const [changed] = await scope.models.Operator.update({ credentialHash: digest }, { where: { id: targetId, disabledAt: null }, transaction: scope.transaction });
    if (changed !== 1) throw new RegistryError('disabled', 'the operator is disabled; issue a new one instead');
    await audit.record({ action: 'operator.rotate', objectType: 'operator', objectId: targetId, after: { credential_rotated: true } });
  });
  return { operatorId: targetId, credential };
}

/** Disables an operator for good (its credential stops working at the COMMIT). The last enabled operator cannot be disabled. */
export async function disableOperator(database: OperatorApiDatabase, targetId: string, actorCredential: string): Promise<void> {
  await asActor(database, actorCredential, async (scope, audit) => {
    const target = await scope.models.Operator.findOne({ where: { id: targetId }, attributes: ['id', 'disabledAt'], transaction: scope.transaction });
    if (target === null) throw new RegistryError('no_such_operator', 'no operator with this id');
    if (target.disabledAt !== null) throw new RegistryError('disabled', 'the operator is disabled already');
    if ((await operatorCount(scope, true)) <= 1) throw new RegistryError('last_operator', 'the last enabled operator cannot be disabled; rotate its credential instead');
    // The time of the database: CHECK (disabled_at >= created_at) compares with its own clock.
    const rows = await scope.query('UPDATE operators SET disabled_at = now() WHERE id = $1 AND disabled_at IS NULL RETURNING disabled_at', [targetId]);
    if (rows.length !== 1) throw new RegistryError('disabled', 'the operator is disabled already');
    await audit.record({ action: 'operator.disable', objectType: 'operator', objectId: targetId, before: { disabled: false }, after: { disabled: true } });
  });
}

export interface ListedOperator {
  readonly id: string;
  readonly name: string;
  readonly createdAt: Date;
  readonly disabledAt: Date | null;
}

export async function listOperators(database: OperatorApiDatabase, actorCredential: string): Promise<ListedOperator[]> {
  return asActor(database, actorCredential, async (scope, audit) => {
    const rows = await scope.models.Operator.findAll({ attributes: ['id', 'name', 'createdAt', 'disabledAt'], order: [['createdAt', 'ASC'], ['id', 'ASC']], limit: 1000, transaction: scope.transaction });
    await audit.record({ action: 'operator.list', objectType: 'operator', after: { rows: rows.length } });
    return rows.map((row) => ({ id: row.id, name: row.name, createdAt: row.createdAt, disabledAt: row.disabledAt }));
  });
}
