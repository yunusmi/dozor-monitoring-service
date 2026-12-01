// Errors of the database carry the row: SQL text, parameters, the values of a unique violation, the instance. Nothing of that leaves
// this module. DbError holds a code, the SQLSTATE and names of the schema; it never has a `cause`.
import { BaseError } from 'sequelize';

const DB_ERROR_CODES = [
  'unique_violation',
  'foreign_key_violation',
  'check_violation',
  'not_null_violation',
  'exclusion_violation',
  'invalid_value',
  'permission_denied',
  'serialization_failure',
  'deadlock',
  'timeout',
  'cancelled',
  'connection',
  'optimistic_lock',
  'validation',
  'aborted_transaction',
  // Wrong use of the client:
  'outside_scope',
  'scope_closed',
  'context_changed',
  'forbidden_statement',
  'invalid_context',
  'wrong_role',
  'unknown',
] as const;
export type DbErrorCode = (typeof DB_ERROR_CODES)[number];

export interface DbErrorDetails {
  readonly sqlState?: string | null;
  readonly constraint?: string | null;
  readonly table?: string | null;
  readonly column?: string | null;
}

const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const STATE = /^[0-9A-Z]{5}$/;
const pick = (value: unknown, form: RegExp): string | null => (typeof value === 'string' && form.test(value) ? value : null);

export class DbError extends Error {
  override readonly name = 'DbError';
  readonly code: DbErrorCode;
  readonly sqlState: string | null;
  readonly constraint: string | null;
  readonly table: string | null;
  readonly column: string | null;

  constructor(code: DbErrorCode, details: DbErrorDetails = {}) {
    const constraint = pick(details.constraint, NAME);
    super(`database: ${code}${constraint === null ? '' : ` (${constraint})`}`);
    this.code = code;
    this.sqlState = pick(details.sqlState, STATE);
    this.constraint = constraint;
    this.table = pick(details.table, NAME);
    this.column = pick(details.column, NAME);
  }
}

const STATES: ReadonlyMap<string, DbErrorCode> = new Map<string, DbErrorCode>([
  ['23505', 'unique_violation'],
  ['23503', 'foreign_key_violation'],
  ['23514', 'check_violation'],
  ['23502', 'not_null_violation'],
  ['23P01', 'exclusion_violation'],
  ['42501', 'permission_denied'],
  ['40001', 'serialization_failure'],
  ['40P01', 'deadlock'],
  ['57014', 'timeout'],
  ['55P03', 'timeout'],
  ['25P03', 'timeout'],
  ['25P02', 'aborted_transaction'],
]);
const CLASSES: ReadonlyMap<string, DbErrorCode> = new Map<string, DbErrorCode>([
  ['22', 'invalid_value'],
  ['08', 'connection'],
  ['53', 'connection'],
  ['28', 'connection'],
  ['57', 'connection'],
]);
const SOCKET_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
]);

const read = (value: unknown, key: string): unknown =>
  (typeof value === 'object' || typeof value === 'function') && value !== null ? Reflect.get(value, key) : undefined;

function codeOf(state: unknown): DbErrorCode | null {
  if (typeof state !== 'string') return null;
  if (SOCKET_CODES.has(state)) return 'connection';
  return STATE.test(state) ? (STATES.get(state) ?? CLASSES.get(state.slice(0, 2)) ?? null) : null;
}

/** Built-in shapes of driver and Sequelize errors, recognised without `instanceof`: the bundle may hold several copies. */
function isDatabaseError(error: unknown): boolean {
  if (error instanceof BaseError) return true;
  const name = read(error, 'name');
  if (typeof name === 'string' && name.startsWith('Sequelize')) return true;
  const code = read(error, 'code');
  if (typeof code === 'string' && SOCKET_CODES.has(code)) return true;
  if (read(error, 'sql') !== undefined || read(error, 'parameters') !== undefined) return true;
  // `name` of a driver error is "error"; a lost or never made connection is a plain Error of pg.
  return read(error, 'severity') !== undefined && typeof code === 'string' && STATE.test(code);
}

/** Every driver or Sequelize error becomes a DbError, with names only. */
export function toDbError(error: unknown): DbError {
  if (error instanceof DbError) return error;
  const name = read(error, 'name');
  const bulk = read(error, 'errors');
  if (name === 'SequelizeBulkRecordError') return toDbError(read(error, 'errors') ?? undefined);
  if (name === 'AggregateError' && Array.isArray(bulk) && bulk.length > 0) return toDbError(bulk[0]);
  const parent = read(error, 'original') ?? error;
  const details: DbErrorDetails = {
    sqlState: pick(read(parent, 'code'), STATE),
    constraint: pick(read(parent, 'constraint'), NAME),
    table: pick(read(parent, 'table'), NAME),
    column: pick(read(parent, 'column'), NAME),
  };
  const own = DB_ERROR_CODES.find((code) => code === read(parent, 'dozorCode'));
  if (own !== undefined) return new DbError(own, details);
  const byState = codeOf(read(parent, 'code'));
  if (byState !== null) return new DbError(byState, details);
  if (name === 'SequelizeOptimisticLockError') return new DbError('optimistic_lock');
  if (name === 'SequelizeUniqueConstraintError') return new DbError('unique_violation', details);
  if (name === 'SequelizeValidationError') return new DbError('validation');
  if (name === 'SequelizeConnectionAcquireTimeoutError') return new DbError('timeout');
  if (typeof name === 'string' && /^Sequelize(?:Connection|Host|Access|InvalidConnection)/.test(name)) return new DbError('connection');
  return new DbError('unknown', details);
}

/** True when the error, its causes or the members of an AggregateError come from the driver or from Sequelize. */
function carriesDatabaseError(error: unknown, depth = 0): boolean {
  if (error === null || error === undefined || error instanceof DbError) return false;
  if (depth > 8) return true;
  if (isDatabaseError(error)) return true;
  const members = read(error, 'errors');
  if (Array.isArray(members) && members.some((member) => carriesDatabaseError(member, depth + 1))) return true;
  return carriesDatabaseError(read(error, 'cause'), depth + 1);
}

/**
 * What a scope throws. An error of the application passes unchanged; a driver or Sequelize error, also as `cause` or inside an
 * AggregateError, never does: the whole error is replaced, because the application error could have copied its text.
 */
export function outgoingError(error: unknown): unknown {
  if (!carriesDatabaseError(error)) return error;
  if (isDatabaseError(error)) return toDbError(error);
  const members = read(error, 'errors');
  const list: readonly unknown[] = Array.isArray(members) ? members : [];
  const inner = list.find((member) => carriesDatabaseError(member)) ?? read(error, 'cause');
  const outgoing = outgoingError(inner);
  return outgoing instanceof DbError ? outgoing : toDbError(inner);
}

/**
 * The form in which a driver error enters Sequelize: no message, detail, position or hint of the server, and the setters swallow what
 * Sequelize adds (`sql`, `parameters`). So the errors seen INSIDE a callback have no values either.
 */
export function quietDriverError(error: unknown): Error {
  const safe = toDbError(error);
  const quiet = new Error(safe.message);
  const socket = pick(read(error, 'code'), /^E[A-Z_]{2,20}$/);
  const props = {
    dozorCode: safe.code,
    code: safe.sqlState ?? socket ?? undefined,
    constraint: safe.constraint ?? undefined,
    table: safe.table ?? undefined,
    column: safe.column ?? undefined,
  };
  for (const [key, value] of Object.entries(props)) Object.defineProperty(quiet, key, { value, enumerable: true });
  for (const key of ['sql', 'parameters']) {
    Object.defineProperty(quiet, key, { get: () => undefined, set: () => undefined, enumerable: false });
  }
  // formatError of Sequelize reads `detail` of an exclusion violation without a check.
  Object.defineProperty(quiet, 'detail', { value: '', enumerable: false });
  return quiet;
}
