// The statements of the scope itself (T-255). A scope costs two round trips before its result is known: BEGIN with the context in one
// simple query, the check of the context with COMMIT in another; DISCARD ALL follows without the caller waiting for it (database.ts).
//
// Both are simple queries of two statements, so their values cannot be parameters. No value is ever written into them as it is: each one
// becomes the hexadecimal form of its UTF-8 bytes, decoded by the server (`convert_from(decode('..', 'hex'), 'UTF8')`). The text of the
// statements is built only from the fixed parts below and the digits 0-9a-f, and is checked against that form before it is sent.
import { DbError } from './errors.ts';
import { DatabaseConfigError } from './params.ts';

/** Transaction-local settings read by the policies. Every scope writes all of them. */
export const CONTEXT_SETTINGS = [
  'app.org_id',
  'app.user_id',
  'app.lookup_email',
  'app.lookup_hash',
  'app.lookup_identity',
  'app.lookup_public',
  // The acting operator (T-197, Q-98): read by the policies of the operator tables, set only by createOperatorDatabase.
  'app.operator_id',
] as const;
export type ContextSetting = (typeof CONTEXT_SETTINGS)[number];
export type Context = Readonly<Partial<Record<ContextSetting, string>>>;

/** Longer than every value a scope sets (an address of 254, an identity of 6 + 1 + 255, a slug or domain of 253). */
const MAX_VALUE_LENGTH = 1_024;
/** The largest statement_timeout the server takes, in ms. */
const MAX_TIMEOUT_MS = 2_147_483_647;
/** What the check before COMMIT casts to an integer when the context is not the one of the scope: its own error, see contextChanged. */
export const CONTEXT_CHANGED_MARKER = 'dozor_context_changed';

/**
 * A text value as an expression of the server. Refused (invalid_context): anything but a string, more than 1024 characters, a control
 * character (U+0000-U+001F, which no context value has; NUL cannot be text at all), a lone surrogate.
 */
export function textLiteral(value: unknown): string {
  if (typeof value !== 'string' || value.length > MAX_VALUE_LENGTH) throw new DbError('invalid_context');
  for (const c of value) if (c < ' ') throw new DbError('invalid_context');
  const bytes = Buffer.from(value, 'utf8');
  // A lone surrogate becomes U+FFFD in UTF-8: the value would not be the one checked before COMMIT.
  if (bytes.toString('utf8') !== value) throw new DbError('invalid_context');
  const hex = bytes.toString('hex');
  if (!/^[0-9a-f]*$/.test(hex)) throw new DbError('invalid_context');
  return `pg_catalog.convert_from(pg_catalog.decode('${hex}', 'hex'), 'UTF8')`;
}

function timeoutText(timeoutMs: number): string {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) throw new DatabaseConfigError('invalid_timeout');
  return String(timeoutMs);
}

const LITERAL = String.raw`pg_catalog\.convert_from\(pg_catalog\.decode\('[0-9a-f]*', 'hex'\), 'UTF8'\)`;
const SET = String.raw`pg_catalog\.set_config\('[a-z_.]+', ${LITERAL}, true\)`;
const SAME = String.raw`pg_catalog\.current_setting\('[a-z_.]+', true\) = ${LITERAL}`;
const ENTER_FORM = new RegExp(
  String.raw`^BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE; SELECT (?:${SET}, )+current_user::text AS role_name, \(SELECT r\.rolsuper FROM pg_catalog\.pg_roles r WHERE r\.rolname = current_user\) AS is_super, \(SELECT r\.rolbypassrls FROM pg_catalog\.pg_roles r WHERE r\.rolname = current_user\) AS is_bypass$`,
);
const COMMIT_FORM = new RegExp(
  String.raw`^SELECT \(CASE WHEN (?:${SAME} AND )+current_user::text = ${LITERAL} THEN '1' ELSE '${CONTEXT_CHANGED_MARKER}' END\)::int AS verified; COMMIT$`,
);

function checked(sql: string, form: RegExp): string {
  // Unreachable while the builders above are right; a mistake there must not reach the server.
  if (!form.test(sql)) throw new DbError('invalid_context');
  return sql;
}

/**
 * BEGIN and the context in one simple query: every setting of CONTEXT_SETTINGS (the unused ones as ''), the timeouts of the scope, and
 * the role with its rights, which the engine checks before the callback runs. Two results: BEGIN, then one row.
 */
export function enterSql(context: Context, timeoutMs: number): string {
  const timeout = textLiteral(timeoutText(timeoutMs));
  const sets = [
    ...CONTEXT_SETTINGS.map((name) => `pg_catalog.set_config('${name}', ${textLiteral(context[name] ?? '')}, true)`),
    `pg_catalog.set_config('statement_timeout', ${timeout}, true)`,
    `pg_catalog.set_config('idle_in_transaction_session_timeout', ${timeout}, true)`,
  ];
  const sql =
    `BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE; SELECT ${sets.join(', ')}, current_user::text AS role_name, ` +
    '(SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.rolname = current_user) AS is_super, ' +
    '(SELECT r.rolbypassrls FROM pg_catalog.pg_roles r WHERE r.rolname = current_user) AS is_bypass';
  return checked(sql, ENTER_FORM);
}

/**
 * The check of the context and COMMIT in one simple query. The check is done by the server: when a setting is not exactly the one the
 * scope started with (also when it is missing: NULL), or the role is another one, it casts CONTEXT_CHANGED_MARKER to an integer and fails;
 * the server then skips the rest of the query, COMMIT never runs and the transaction is aborted. An aborted transaction fails at the
 * check as well (25P02). Two results: one row with `verified` 1, then COMMIT.
 */
export function commitSql(context: Context, roleName: string): string {
  const same = CONTEXT_SETTINGS.map((name) => `pg_catalog.current_setting('${name}', true) = ${textLiteral(context[name] ?? '')}`);
  const sql =
    `SELECT (CASE WHEN ${same.join(' AND ')} AND current_user::text = ${textLiteral(roleName)} ` +
    `THEN '1' ELSE '${CONTEXT_CHANGED_MARKER}' END)::int AS verified; COMMIT`;
  return checked(sql, COMMIT_FORM);
}

/**
 * The failure of the check of commitSql: its cast of the marker, 22P02 with the marker in the message (quoted differently in other
 * languages of the server). Any other error of that query keeps its own code; all of them leave the transaction uncommitted.
 */
export function contextChanged(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const code: unknown = Reflect.get(error, 'code');
  const message: unknown = Reflect.get(error, 'message');
  return code === '22P02' && typeof message === 'string' && message.includes(CONTEXT_CHANGED_MARKER);
}
