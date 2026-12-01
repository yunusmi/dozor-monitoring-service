'use strict';
// The frame of every migration and seeder. Applied migrations use these helpers: never change what one produces, only add new ones.
const LOCK_KEY = 7022001;
const TABLE = /^[a-z][a-z0-9_]{0,62}$/;

/** What may be printed: the text of syntax and schema errors (class 42), otherwise only codes and names, never values. */
function safeError(error) {
  if (error instanceof Error && error.dozorMigration === true) return error;
  const parent = (error && error.original) || error || {};
  const state = typeof parent.code === 'string' && /^[0-9A-Z]{5}$/.test(parent.code) ? parent.code : 'unknown';
  const names = [parent.table, parent.constraint].filter((n) => typeof n === 'string' && /^[A-Za-z0-9_]{1,63}$/.test(n));
  const text = state.startsWith('42') ? `: ${parent.message}` : '';
  return new Error(`migration failed, nothing was changed (SQLSTATE ${state}${names.length > 0 ? `, ${names.join('.')}` : ''})${text}`);
}

function refuse(text) {
  return Object.assign(new Error(text), { dozorMigration: true });
}

/** One transaction, as dozor_owner, one migration at a time (advisory lock), short lock waits. */
async function inTransaction(queryInterface, work) {
  const { sequelize } = queryInterface;
  const transaction = await sequelize.transaction();
  const q = (sql) => sequelize.query(sql, { transaction, raw: true, logging: false });
  try {
    const [rows] = await q(
      'SELECT current_user::text AS name, (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) AS privileged',
    );
    if (rows.length !== 1 || rows[0].name !== 'dozor_owner' || rows[0].privileged !== false) {
      throw refuse('migrations and seeders run as dozor_owner only');
    }
    await q("SET LOCAL search_path = public, pg_temp; SET LOCAL lock_timeout = '10s'; SET LOCAL client_min_messages = warning");
    await q(`SELECT pg_advisory_xact_lock(${LOCK_KEY})`);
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

/** A migration file: `module.exports = migration({ up: [sql or async (q) => ...], down: [...] })`. */
function migration(list) {
  return {
    up: (queryInterface) => inTransaction(queryInterface, (q) => steps(q, list.up)),
    down: (queryInterface) => inTransaction(queryInterface, (q) => steps(q, list.down)),
    steps: list,
  };
}

/**
 * Writing data as the owner. FORCE row level security also filters dozor_owner, and it has no policy: without this every
 * statement would silently touch no rows. FORCE is lifted and restored inside the transaction of the migration, under the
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
/** CHECK expression: an email address. The full rule belongs to the API. */
const email = (column) => `length(${column}::text) BETWEEN 3 AND 254 AND ${column}::text ~ '^[^[:space:]@]+@[^[:space:]@]+$'`;

module.exports = {
  EMAIL,
  HASH,
  IDENTITY,
  LOCK_KEY,
  ORG,
  PUBLIC_KEY,
  USER,
  byOrg,
  email,
  envelope,
  idList,
  inTransaction,
  migration,
  policy,
  refuse,
  rls,
  tenantPolicy,
  withoutForce,
};
