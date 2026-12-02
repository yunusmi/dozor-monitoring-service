'use strict';
// The frame of every migration and seeder. Applied migrations use these helpers: never change what one produces, only add new ones.
const path = require('node:path');

const LOCK_KEY = 7022001;
const TABLE = /^[a-z][a-z0-9_]{0,62}$/;

const FILE = /^\d{4}[a-z0-9-]*$/;

/**
 * What may be printed: the text of syntax and schema errors (class 42) and of a programming error of a step, otherwise only codes and
 * names, never values and never the address of the server.
 */
function safeError(error) {
  if (error instanceof Error && error.dozorMigration === true) return error;
  const parent = (error && error.original) || error || {};
  const state = typeof parent.code === 'string' && /^[0-9A-Z]{5}$/.test(parent.code) ? parent.code : null;
  const database = state !== null || error?.sql !== undefined || /^Sequelize/.test(String(error?.name)) || typeof parent.code === 'string';
  if (!database && error instanceof Error) {
    return Object.assign(new Error(`migration failed, nothing was changed: ${error.name}: ${error.message}`), { stack: error.stack });
  }
  const names = [parent.table, parent.constraint].filter((n) => typeof n === 'string' && /^[A-Za-z0-9_]{1,63}$/.test(n));
  const text = state?.startsWith('42') ? `: ${parent.message}` : '';
  return new Error(
    `migration failed, nothing was changed (${state === null ? 'no connection or no SQLSTATE' : `SQLSTATE ${state}`}${names.length > 0 ? `, ${names.join('.')}` : ''})${text}`,
  );
}

function refuse(text) {
  return Object.assign(new Error(text), { dozorMigration: true });
}

/** One transaction, as dozor_owner, one migration at a time (advisory lock), short lock waits. */
async function inTransaction(queryInterface, work) {
  const { sequelize } = queryInterface;
  let transaction;
  try {
    transaction = await sequelize.transaction();
  } catch (error) {
    throw safeError(error);
  }
  const q = (sql) => sequelize.query(sql, { transaction, raw: true, logging: false });
  try {
    const [rows] = await q(
      'SELECT current_user::text AS name, (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) AS privileged',
    );
    if (rows.length !== 1 || rows[0].name !== 'dozor_owner' || rows[0].privileged !== false) {
      throw refuse('migrations and seeders run as dozor_owner only');
    }
    // row_security off does not bypass anything: a statement RLS would filter becomes an error (42501). Under FORCE the owner would
    // otherwise silently see no rows: an UPDATE changes nothing, ADD FOREIGN KEY and VALIDATE pass over rows that violate them.
    await q(
      "SET LOCAL search_path = public, pg_temp; SET LOCAL lock_timeout = '10s'; SET LOCAL client_min_messages = warning; SET LOCAL row_security = off",
    );
    await q(`SELECT pg_advisory_xact_lock(${LOCK_KEY})`);
    // Unique names and addresses of letters outside ASCII depend on it (LC_CTYPE of the database, "C" would keep two).
    const [[ctype]] = await q("SELECT lower('ПРОД') = 'прод' AS ok");
    if (ctype.ok !== true) throw refuse('LC_CTYPE of this database does not know letters outside ASCII');
    await work(q);
    await transaction.commit();
  } catch (error) {
    if (!transaction.finished) {
      try {
        await transaction.rollback();
      } catch {
        // The connection is gone: the server rolls back by itself. The first error is the one to report.
      }
    }
    throw safeError(error);
  }
}

async function steps(q, list) {
  for (const step of list) await (typeof step === 'string' ? q(step) : step(q));
}

/**
 * sequelize-cli lists a migration in SequelizeMeta after the transaction, and reads the list before the lock. So a crash in between, or a
 * second run at the same time, would run a migration twice. The mark is made in the same transaction as the migration, under the lock.
 */
async function markUp(q, name) {
  await q('CREATE TABLE IF NOT EXISTS public.migration_marks (name text PRIMARY KEY, applied_at timestamptz(3) NOT NULL DEFAULT now())');
  const [rows] = await q(`SELECT 1 FROM public.migration_marks WHERE name = '${name}'`);
  if (rows.length > 0) throw refuse(`${name} is already applied, see "A migration that is applied but not listed" in the README`);
  await q(`INSERT INTO public.migration_marks (name) VALUES ('${name}')`);
}

async function markDown(q, name) {
  const [[table]] = await q("SELECT to_regclass('public.migration_marks') IS NOT NULL AS there");
  const [rows] = table.there ? await q(`SELECT 1 FROM public.migration_marks WHERE name = '${name}'`) : [[]];
  if (rows.length === 0) throw refuse(`${name} is not applied`);
  await q(`DELETE FROM public.migration_marks WHERE name = '${name}'`);
  const [left] = await q('SELECT 1 FROM public.migration_marks LIMIT 1');
  if (left.length === 0) await q('DROP TABLE public.migration_marks');
}

/** A migration file: `module.exports = migration(__filename, { up: [sql or async (q) => ...], down: [...] })`. */
function migration(file, list) {
  const name = path.basename(file, '.cjs');
  if (!FILE.test(name)) throw refuse('invalid migration name');
  return {
    up: (queryInterface) =>
      inTransaction(queryInterface, async (q) => {
        await markUp(q, name);
        await steps(q, list.up);
      }),
    down: (queryInterface) =>
      inTransaction(queryInterface, async (q) => {
        await steps(q, list.down);
        await markDown(q, name);
      }),
    steps: list,
    name,
  };
}

/**
 * Writing data as the owner, and adding or validating a constraint over filled tables. FORCE row level security also filters dozor_owner,
 * and it has no policy: without this every such statement is an error (see row_security above). FORCE is lifted and restored inside the transaction of the migration, under the
 * ACCESS EXCLUSIVE lock of ALTER TABLE, so no other session ever sees the table without it and a failure restores it.
 * List every table the statements read or write, also through triggers.
 */
async function withoutForce(q, tables, work) {
  for (const table of tables) {
    if (!TABLE.test(table)) throw refuse('invalid table name');
    const [rows] = await q(`SELECT relforcerowsecurity AS f FROM pg_class WHERE oid = 'public.${table}'::regclass`);
    if (rows[0].f !== true) throw refuse(`table ${table} has no FORCE ROW LEVEL SECURITY`);
    await q(`ALTER TABLE public.${table} NO FORCE ROW LEVEL SECURITY`);
  }
  await work(q);
  // Pending deferred constraint events would block the ALTER.
  await q('SET CONSTRAINTS ALL IMMEDIATE');
  for (const table of tables) await q(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY`);
}

// ---- SQL fragments ------------------------------------------------------------------------------------------------------
// Missing or empty setting: NULL, no row matches. Malformed: an error. The sub-select is evaluated once per statement.
const ORG = "(SELECT nullif(current_setting('app.org_id', true), '')::uuid)";
const USER = "(SELECT nullif(current_setting('app.user_id', true), '')::uuid)";
const HASH = "(SELECT decode(nullif(current_setting('app.lookup_hash', true), ''), 'hex'))";
const EMAIL = "(SELECT nullif(current_setting('app.lookup_email', true), '')::public.citext)";
const IDENTITY = "(SELECT nullif(current_setting('app.lookup_identity', true), ''))";
const PUBLIC_KEY = "(SELECT nullif(current_setting('app.lookup_public', true), ''))";

/** ENABLE and FORCE. A table without policies is closed for everybody except dozor_system. */
const rls = (table) => `ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY; ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`;
/** One policy TO dozor_app. `check` is given for INSERT, UPDATE and ALL. */
const policy = (table, name, command, using, check) =>
  `CREATE POLICY ${name} ON public.${table} FOR ${command} TO dozor_app` +
  (using === null ? '' : ` USING (${using})`) +
  (check === undefined ? '' : ` WITH CHECK (${check})`) +
  ';';
const byOrg = `org_id = ${ORG}`;
/** The policy of a tenant table: all commands, both for the rows read and for the rows written. */
const tenantPolicy = (table) => policy(table, 'tenant', 'ALL', byOrg, byOrg);
/** CHECK expression: the frame of an envelope of @dozor/crypto, format v1. */
const envelope = (column) =>
  `CASE WHEN octet_length(${column}) BETWEEN 31 AND 65598 THEN get_byte(${column}, 0) = 1 AND get_byte(${column}, 1) BETWEEN 1 AND 32 ` +
  `AND octet_length(${column}) >= 30 + get_byte(${column}, 1) ELSE ${column} IS NULL END`;
/** CHECK expression: a list of ids without NULL, one-dimensional, at most `max` elements. */
const idList = (column, max) =>
  `array_position(${column}, NULL) IS NULL AND cardinality(${column}) <= ${max} AND coalesce(array_ndims(${column}), 1) = 1`;
/** CHECK expression: at most `max` characters and not blank. */
const label = (column, max) => `length(${column}) <= ${max} AND btrim(${column}) <> ''`;
/** CHECK expression: a name that is accepted where an id is accepted too must not look like one. */
const notUuid = (column) => `${column} !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'`;
/** Columns of times: milliseconds, the precision of JavaScript dates (a cursor built from a finer time skips rows). Truncated, so never in the future. */
const TIME = 'timestamptz(3)';
const NOW = "timestamptz(3) NOT NULL DEFAULT date_trunc('milliseconds', now())";
/** CHECK expression: an email address. The full rule belongs to the API. */
const email = (column) => `length(${column}::text) BETWEEN 3 AND 254 AND ${column}::text ~ '^[^[:space:]@]+@[^[:space:]@]+$'`;

module.exports = {
  EMAIL,
  HASH,
  IDENTITY,
  LOCK_KEY,
  NOW,
  ORG,
  PUBLIC_KEY,
  TIME,
  USER,
  byOrg,
  email,
  envelope,
  idList,
  inTransaction,
  label,
  migration,
  notUuid,
  policy,
  refuse,
  rls,
  tenantPolicy,
  withoutForce,
};
