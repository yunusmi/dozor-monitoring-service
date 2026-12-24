// Reads pg_catalog and compares it with the declared matrix and the recorded expressions (`src/models/*/area.ts`). Everything that is not
// declared is a problem: a relation, a grant, a policy, a function, a default privilege, a role membership. Used by the integration tests.
import { createHash } from 'node:crypto';
import type { Client } from 'pg';
import type { AreaAccess, Columns, Grants, Recorded } from './area.ts';
import { EXTENSION_FUNCTIONS } from './extension-functions.ts';

/** dozor_operator and dozor_stats since T-197 (Q-98): the admin API, and the owner of its aggregate functions. */
export const PRODUCT_ROLES = ['dozor_owner', 'dozor_app', 'dozor_system', 'dozor_operator', 'dozor_stats'] as const;
/** The roles of the product as a SQL list, for the queries below. */
const ROLE_LIST = PRODUCT_ROLES.map((role) => `'${role}'`).join(', ');
/**
 * The only role membership of the product (Q-98): dozor_owner may SET ROLE dozor_stats, so that a migration can give it the aggregate
 * functions (ALTER FUNCTION ... OWNER TO), but inherits nothing of it (no rights, no policies) and cannot grant it on.
 */
export const STATS_MEMBERSHIP = 'dozor_stats > dozor_owner admin=false inherit=false set=true';
/** The search_path of a function of dozor_stats: nothing a caller can put first. */
export const DEFINER_SEARCH_PATH = 'search_path=pg_catalog, pg_temp';

export interface RelationRow {
  schema: string;
  name: string;
  kind: string;
  owner: string;
  rls: boolean;
  force: boolean;
}
export interface GrantRow {
  schema: string;
  name: string;
  column: string | null;
  grantee: string;
  privilege: string;
  grantable: boolean;
}
export interface PolicyRow {
  table: string;
  name: string;
  command: string;
  permissive: string;
  roles: string[];
  using: string | null;
  check: string | null;
}
export interface FunctionRow {
  signature: string;
  schema: string;
  owner: string;
  definer: boolean;
  config: string[] | null;
  executors: string[];
  /**
   * What is recorded of a function (sourceHash): its whole definition as pg_get_functiondef prints it, so the body and every attribute
   * (arguments with names and defaults, result, language, volatility, STRICT, LEAKPROOF, PARALLEL, COST, ROWS, SUPPORT, SECURITY,
   * SET). Owner and rights are not in it: checkCatalog checks them by themselves. An aggregate has no such text: its arguments and the
   * fields of pg_aggregate stand for it.
   */
  source: string;
}
export interface ColumnRow {
  table: string;
  column: string;
  type: string;
  checks: string | null;
}
export interface RoleRow {
  name: string;
  login: boolean;
  super: boolean;
  bypass: boolean;
  createrole: boolean;
  createdb: boolean;
  replication: boolean;
  config: string[] | null;
}
export interface Catalog {
  relations: RelationRow[];
  grants: GrantRow[];
  policies: PolicyRow[];
  functions: FunctionRow[];
  triggers: { name: string; definition: string; enabled: string }[];
  views: { name: string; definition: string }[];
  publicExtensionFunctions: string[];
  columns: ColumnRow[];
  roles: RoleRow[];
  memberships: { role: string; member: string; admin: boolean; inherit: boolean; set: boolean }[];
  defaultPrivileges: { owner: string; schema: string; type: string; grantee: string; privilege: string }[];
  schemaRights: { schema: string; grantee: string; privilege: string }[];
  databaseRights: { grantee: string; privilege: string }[];
  roleSettings: { role: string; settings: string[] }[];
}

const notExtension = (classid: string, oid: string): string =>
  `NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.classid = '${classid}'::regclass AND d.objid = ${oid} AND d.deptype = 'e')`;
const userSchema = (column: string): string => `${column} NOT IN ('pg_catalog', 'information_schema') AND ${column} !~ '^pg_(toast|temp)'`;
const grantee = (column: string): string => `CASE ${column} WHEN 0 THEN 'PUBLIC' ELSE pg_get_userbyid(${column})::text END`;

export const sourceHash = (source: string): string => createHash('sha256').update(source.replaceAll('\r\n', '\n')).digest('hex');

/** The fields of pg_aggregate of the aggregate `p` as one text, by names: an aggregate has no pg_get_functiondef. */
const AGGREGATE_FIELDS = `SELECT concat_ws(' ', a.aggkind, a.aggnumdirectargs, a.aggtransfn::regproc, a.aggfinalfn::regproc, a.aggcombinefn::regproc,
           a.aggserialfn::regproc, a.aggdeserialfn::regproc, a.aggmtransfn::regproc, a.aggminvtransfn::regproc, a.aggmfinalfn::regproc,
           a.aggfinalextra, a.aggmfinalextra, a.aggfinalmodify, a.aggmfinalmodify, a.aggsortop::regoperator, a.aggtranstype::regtype,
           a.aggtransspace, a.aggmtranstype::regtype, a.aggmtransspace, coalesce(quote_literal(a.agginitval), '-'),
           coalesce(quote_literal(a.aggminitval), '-'))
      FROM pg_catalog.pg_aggregate a WHERE a.aggfnoid = p.oid`;

/**
 * Timescale numbers hypertables, chunks and aggregates with sequences that neither a rollback nor up-down-up resets. Names that differ only
 * there are the same object.
 */
export function normaliseTimescale(text: string): string {
  return text
    .replaceAll(/\b_hyper_\d+_\d+(?=_|\b)/g, '_hyper_N_N')
    .replaceAll(/\bcompress_hyper_\d+_\d+(?=_|\b)/g, 'compress_hyper_N_N')
    .replaceAll(/\b(_materialized_hypertable|_compressed_hypertable|_partial_view|_direct_view)_\d+/g, '$1_N')
    .replaceAll(/\b\d+_\d+_(?=[A-Za-z_])/g, 'N_N_')
    .replaceAll(/\bconstraint_\d+\b/g, 'constraint_N')
    .replaceAll(/\b(cagg_watermark|continuous_agg_invalidation_trigger)\('?\d+'?\)/g, '$1(N)');
}

/** Any role may read the catalogs. Run it as dozor_owner, with the transaction the caller is in. */
export async function readCatalog(client: Client): Promise<Catalog> {
  const rows = async <T extends object>(sql: string): Promise<T[]> => (await client.query<T>(sql)).rows;
  return {
    relations: await rows<RelationRow>(`
      SELECT n.nspname::text AS schema, c.relname::text AS name, c.relkind::text AS kind, pg_get_userbyid(c.relowner)::text AS owner,
             c.relrowsecurity AS rls, c.relforcerowsecurity AS force
        FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S') AND ${userSchema('n.nspname')} AND ${notExtension('pg_class', 'c.oid')}
       ORDER BY 1, 2`),
    grants: await rows<GrantRow>(`
      SELECT n.nspname::text AS schema, c.relname::text AS name, NULL::text AS column, ${grantee('a.grantee')} AS grantee,
             a.privilege_type AS privilege, a.is_grantable AS grantable
        FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace, aclexplode(c.relacl) a
       WHERE ${userSchema('n.nspname')} AND a.grantee <> c.relowner
         AND (${notExtension('pg_class', 'c.oid')} OR pg_get_userbyid(a.grantee) IN (${ROLE_LIST}))
      UNION ALL
      SELECT n.nspname::text, c.relname::text, t.attname::text, ${grantee('a.grantee')}, a.privilege_type, a.is_grantable
        FROM pg_catalog.pg_attribute t JOIN pg_catalog.pg_class c ON c.oid = t.attrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace, aclexplode(t.attacl) a
       WHERE ${userSchema('n.nspname')} AND NOT t.attisdropped AND a.grantee <> c.relowner
       ORDER BY 1, 2, 3, 4, 5`),
    policies: await rows<PolicyRow>(`
      SELECT p.tablename::text AS table, p.policyname::text AS name, p.cmd AS command, p.permissive, p.roles::text[] AS roles,
             p.qual AS using, p.with_check AS check
        FROM pg_catalog.pg_policies p WHERE p.schemaname = 'public' ORDER BY 1, 2`),
    functions: await rows<FunctionRow>(`
      SELECT n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS signature, n.nspname::text AS schema,
             pg_get_userbyid(p.proowner)::text AS owner, p.prosecdef AS definer, p.proconfig AS config,
             CASE WHEN p.prokind = 'a' THEN 'aggregate (' || pg_get_function_arguments(p.oid) || ') ' || (${AGGREGATE_FIELDS})
                  ELSE pg_get_functiondef(p.oid) END AS source,
             (SELECT coalesce(array_agg(${grantee('a.grantee')} ORDER BY 1), '{}')
                FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE a.grantee <> p.proowner) AS executors
        FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       WHERE ${userSchema('n.nspname')} AND ${notExtension('pg_proc', 'p.oid')} ORDER BY 1`),
    triggers: await rows<Catalog['triggers'][number]>(`
      SELECT c.relname || '.' || t.tgname AS name, pg_get_triggerdef(t.oid) AS definition, t.tgenabled::text AS enabled
        FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE NOT t.tgisinternal AND n.nspname = 'public' AND ${notExtension('pg_class', 'c.oid')} ORDER BY 1`),
    views: await rows<Catalog['views'][number]>(`
      SELECT c.relname::text AS name, coalesce(c.reloptions::text, '') || ' ' || pg_get_viewdef(c.oid) AS definition
        FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind IN ('v', 'm') AND n.nspname = 'public' AND ${notExtension('pg_class', 'c.oid')} ORDER BY 1`),
    publicExtensionFunctions: (
      await rows<{ f: string }>(`
      SELECT n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS f
        FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       WHERE ${userSchema('n.nspname')} AND NOT ${notExtension('pg_proc', 'p.oid')}
         AND EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                      WHERE a.grantee = 0 OR pg_get_userbyid(a.grantee) IN ('dozor_app', 'dozor_system', 'dozor_operator', 'dozor_stats'))
       ORDER BY 1`)
    ).map((row) => row.f),
    columns: await rows<ColumnRow>(`
      SELECT c.relname::text AS table, t.attname::text AS column, format_type(t.atttypid, t.atttypmod) AS type,
             (SELECT string_agg(pg_get_constraintdef(k.oid), ' ') FROM pg_catalog.pg_constraint k
               WHERE k.conrelid = c.oid AND k.contype = 'c' AND k.conkey = ARRAY[t.attnum]) AS checks
        FROM pg_catalog.pg_attribute t JOIN pg_catalog.pg_class c ON c.oid = t.attrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND t.attnum > 0 AND NOT t.attisdropped AND ${notExtension('pg_class', 'c.oid')}
       ORDER BY 1, t.attnum`),
    roles: await rows<RoleRow>(`
      SELECT rolname::text AS name, rolcanlogin AS login, rolsuper AS super, rolbypassrls AS bypass, rolcreaterole AS createrole,
             rolcreatedb AS createdb, rolreplication AS replication, rolconfig AS config
        FROM pg_catalog.pg_roles WHERE rolname IN (${ROLE_LIST}) ORDER BY 1`),
    memberships: await rows<Catalog['memberships'][number]>(`
      SELECT pg_get_userbyid(m.roleid)::text AS role, pg_get_userbyid(m.member)::text AS member, m.admin_option AS admin,
             m.inherit_option AS inherit, m.set_option AS set
        FROM pg_catalog.pg_auth_members m ORDER BY 1, 2`),
    defaultPrivileges: await rows<Catalog['defaultPrivileges'][number]>(`
      SELECT pg_get_userbyid(d.defaclrole)::text AS owner, coalesce(n.nspname::text, '') AS schema, d.defaclobjtype::text AS type,
             ${grantee('a.grantee')} AS grantee, a.privilege_type AS privilege
        FROM pg_catalog.pg_default_acl d LEFT JOIN pg_catalog.pg_namespace n ON n.oid = d.defaclnamespace, aclexplode(d.defaclacl) a
       ORDER BY 1, 2, 3, 4, 5`),
    schemaRights: await rows<Catalog['schemaRights'][number]>(`
      SELECT n.nspname::text AS schema, ${grantee('a.grantee')} AS grantee, a.privilege_type AS privilege
        FROM pg_catalog.pg_namespace n, aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) a
       WHERE a.grantee <> n.nspowner AND (n.nspname = 'public' OR pg_get_userbyid(a.grantee) IN (${ROLE_LIST}))
       ORDER BY 1, 2, 3`),
    databaseRights: await rows<Catalog['databaseRights'][number]>(`
      SELECT ${grantee('a.grantee')} AS grantee, a.privilege_type AS privilege
        FROM pg_catalog.pg_database b, aclexplode(coalesce(b.datacl, acldefault('d', b.datdba))) a
       WHERE b.datname = current_database() AND a.grantee <> b.datdba ORDER BY 1, 2`),
    roleSettings: await rows<Catalog['roleSettings'][number]>(`
      SELECT coalesce(pg_get_userbyid(nullif(s.setrole, 0))::text, 'ALL') AS role, s.setconfig AS settings
        FROM pg_catalog.pg_db_role_setting s
       WHERE (s.setdatabase = 0 OR s.setdatabase = (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database()))
         AND (s.setrole = 0 OR pg_get_userbyid(s.setrole) IN (${ROLE_LIST}))`),
  };
}

const SENSITIVE = /token|secret|password|passwd|passphrase|credential|private|api_?key|otp|pin(?:_|$)|(?:^|_)code|hmac/;
const CARRIES_TEXT = /^(?:text|bytea|citext|json|jsonb|character|"char"|xml|name)/;

/** Secrets are stored only as envelopes, tokens and codes only as hashes: by name, by type and by the CHECK of the column. */
function plainSecretProblem(column: ColumnRow): string | null {
  const checks = column.checks ?? '';
  const where = `${column.table}.${column.column}`;
  if (column.type === 'bytea') {
    if (column.column.endsWith('_hash') && /octet_length\(\w+\) = 32/.test(checks)) return null;
    if (column.column.endsWith('_enc') && /get_byte\(\w+, 0\) = 1/.test(checks)) return null;
    return `bytea column ${where} is neither a 32-byte *_hash nor an *_enc envelope with its CHECK`;
  }
  if (!SENSITIVE.test(column.column) || !CARRIES_TEXT.test(column.type)) return null;
  if (column.type === 'text' && /_(?:hash|mac)$/.test(column.column) && /argon2id|v1\[\.\]/.test(checks)) return null;
  return `column ${where} may hold a plain secret or token`;
}

function expectedGrants(schema: string, name: string, role: string, grants: Grants): string[] {
  const out: string[] = [];
  const add = (privilege: string, columns: Columns | undefined): void => {
    if (columns === 'all') out.push(`${schema}.${name} ${privilege} ${role}`);
    else for (const column of columns ?? []) out.push(`${schema}.${name}(${column}) ${privilege} ${role}`);
  };
  add('SELECT', grants.select);
  add('INSERT', grants.insert);
  add('UPDATE', grants.update);
  if (grants.delete === true) add('DELETE', 'all');
  return out;
}

/** Everything in the catalog that is not declared, and everything declared that is missing. Empty when they are the same. */
export function checkCatalog(
  catalog: Catalog,
  area: AreaAccess,
  recorded: Recorded,
  extensionFunctions: readonly string[] = EXTENSION_FUNCTIONS,
): string[] {
  const problems: string[] = [];
  const compare = (what: string, actual: readonly string[], expected: readonly string[]): void => {
    const have = new Set(actual);
    const want = new Set(expected);
    for (const item of have) if (!want.has(item)) problems.push(`${what} not declared: ${item}`);
    for (const item of want) if (!have.has(item)) problems.push(`${what} missing: ${item}`);
  };
  const other = area.otherSchemas ?? [];
  const views = area.views ?? {};
  const sequences = area.sequences ?? {};
  const notSecret = area.notSecret ?? {};

  // Relations
  const names = [...Object.keys(area.tables), ...Object.keys(area.withoutRls), ...Object.keys(views), ...Object.keys(sequences)];
  compare('relation', catalog.relations.filter((r) => !other.includes(r.schema)).map((r) => `${r.schema}.${r.name}`), names.map((name) => `public.${name}`));
  for (const relation of catalog.relations) {
    const name = `${relation.schema}.${relation.name}`;
    if (relation.owner !== 'dozor_owner') problems.push(`${name} is owned by ${relation.owner}`);
    if (relation.schema !== 'public') continue;
    const expectedKinds = views[relation.name] !== undefined ? ['v'] : sequences[relation.name] !== undefined ? ['S'] : ['r', 'p'];
    if (!expectedKinds.includes(relation.kind)) problems.push(`${name} is of kind ${relation.kind}, not ${expectedKinds.join(' or ')}`);
    if (!expectedKinds.includes('r') || area.withoutRls[relation.name] !== undefined) continue;
    if (!relation.rls) problems.push(`${name} has no ENABLE ROW LEVEL SECURITY`);
    if (!relation.force) problems.push(`${name} has no FORCE ROW LEVEL SECURITY`);
  }
  for (const name of Object.keys(area.withoutRls)) {
    if (Object.keys(area.tables[name]?.app ?? {}).length > 0) problems.push(`public.${name} has no RLS and declares grants for dozor_app`);
  }

  // Grants
  const statsReads = area.statsReads ?? {};
  const definers = area.definers ?? [];
  const expected = [
    ...[...Object.entries(area.tables), ...Object.entries(views)].flatMap(([name, t]) => [
      ...expectedGrants('public', name, 'dozor_app', t.app),
      ...expectedGrants('public', name, 'dozor_system', t.system),
      ...expectedGrants('public', name, 'dozor_operator', 'operator' in t ? (t.operator ?? {}) : {}),
    ]),
    // dozor_stats: SELECT of the declared columns, nothing else (Q-98)
    ...Object.entries(statsReads).flatMap(([name, columns]) => expectedGrants('public', name, 'dozor_stats', { select: columns })),
  ];
  for (const [name, privileges] of Object.entries(sequences)) {
    expected.push(...privileges.app.map((p) => `public.${name} ${p} dozor_app`), ...privileges.system.map((p) => `public.${name} ${p} dozor_system`));
  }
  const grantName = (g: GrantRow): string => `${g.schema}.${g.name}${g.column === null ? '' : `(${g.column})`} ${g.privilege} ${g.grantee}`;
  const isOther = (g: GrantRow): boolean => other.includes(g.schema);
  compare('grant', catalog.grants.filter((g) => !isOther(g)).map(grantName), expected);
  // One direction only: chunks, and the grants Timescale copies to them, exist when there are rows.
  for (const name of new Set(catalog.grants.filter(isOther).map((g) => normaliseTimescale(grantName(g))))) {
    if (area.otherGrants?.includes(name) !== true) problems.push(`grant not declared: ${name}`);
  }
  for (const grant of catalog.grants) {
    if (grant.grantable) problems.push(`grant option: ${grantName(grant)}`);
    if (grant.schema !== 'public' && grant.grantee !== 'dozor_system') problems.push(`grant outside public: ${grantName(grant)}`);
  }

  // Policies. Those TO dozor_stats are one per table of statsReads, `stats_read` FOR SELECT, and nothing else (Q-98).
  const STATS_POLICY = 'stats_read';
  compare(
    'policy',
    catalog.policies.map((p) => `${p.table}.${p.name} ${p.command}`),
    [
      ...Object.entries(area.tables).flatMap(([table, t]) => Object.entries(t.policies).map(([name, p]) => `${table}.${name} ${p.command}`)),
      ...Object.keys(statsReads).map((table) => `${table}.${STATS_POLICY} SELECT`),
    ],
  );
  for (const policy of catalog.policies) {
    const name = `${policy.table}.${policy.name}`;
    const reads = policy.command !== 'INSERT';
    const writes = policy.command === 'ALL' || policy.command === 'INSERT' || policy.command === 'UPDATE';
    const stats = policy.name === STATS_POLICY && statsReads[policy.table] !== undefined;
    const role = stats ? 'dozor_stats' : (area.tables[policy.table]?.policies[policy.name]?.role ?? 'dozor_app');
    if (policy.roles.join() !== role) problems.push(`policy ${name} is for ${policy.roles.join(', ')}`);
    if (stats && policy.command !== 'SELECT') problems.push(`policy ${name} of dozor_stats is not SELECT only`);
    if (policy.permissive !== 'PERMISSIVE') problems.push(`policy ${name} is ${policy.permissive}`);
    if (reads && policy.using === null) problems.push(`policy ${name} has no USING`);
    if (writes && policy.check === null) problems.push(`policy ${name} has no WITH CHECK`);
    if (policy.using !== null && policy.check !== null && policy.using !== policy.check) problems.push(`policy ${name}: USING and WITH CHECK differ`);
    for (const expression of [policy.using, policy.check]) {
      for (const setting of area.tables[policy.table]?.policies[policy.name]?.settings ?? []) {
        if (expression !== null && !expression.includes(`current_setting('${setting}'`)) problems.push(`policy ${name} does not read ${setting}`);
      }
    }
    const record = recorded.policies[name];
    if (record === undefined) problems.push(`policy ${name} is not recorded`);
    else if (record.using !== policy.using || record.check !== policy.check) {
      problems.push(`policy ${name} differs from the recorded one: ${JSON.stringify({ using: policy.using, check: policy.check })}`);
    }
  }
  for (const name of Object.keys(recorded.policies)) {
    if (!catalog.policies.some((p) => `${p.table}.${p.name}` === name)) problems.push(`recorded policy missing: ${name}`);
  }

  // Functions, triggers, views
  const ours = catalog.functions.filter((f) => !other.includes(f.schema));
  compare('function', ours.map((f) => f.signature), [...area.functions, ...definers]);
  for (const fn of catalog.functions) {
    if (fn.config?.some((c) => c.startsWith('search_path=')) !== true) problems.push(`function ${fn.signature} has no pinned search_path`);
    if (definers.includes(fn.signature)) {
      // Q-98: a reviewed aggregate of dozor_stats, for dozor_operator only
      if (!fn.definer) problems.push(`function ${fn.signature} of dozor_stats is not SECURITY DEFINER`);
      if (fn.owner !== 'dozor_stats') problems.push(`function ${fn.signature} is owned by ${fn.owner}, not dozor_stats`);
      if (fn.executors.join() !== 'dozor_operator') problems.push(`function ${fn.signature} is executable by ${fn.executors.join(', ') || 'nobody'}, not dozor_operator only`);
      if (fn.config?.join() !== DEFINER_SEARCH_PATH) problems.push(`function ${fn.signature} has the settings ${String(fn.config)}, not ${DEFINER_SEARCH_PATH} only`);
      continue;
    }
    if (fn.executors.length > 0) problems.push(`function ${fn.signature} is executable by ${fn.executors.join(', ')}`);
    if (fn.definer) problems.push(`function ${fn.signature} is SECURITY DEFINER`);
    if (fn.owner !== 'dozor_owner') problems.push(`function ${fn.signature} is owned by ${fn.owner}`);
  }
  const sameAsRecorded = (what: string, actual: readonly [string, string][], expectedOnes: Readonly<Record<string, string>>): void => {
    for (const [name, value] of actual) {
      if (expectedOnes[name] === undefined) problems.push(`${what} ${name} is not recorded: ${value}`);
      else if (expectedOnes[name] !== value) problems.push(`${what} ${name} differs from the recorded one: ${value}`);
    }
    for (const name of Object.keys(expectedOnes)) if (!actual.some(([n]) => n === name)) problems.push(`recorded ${what} missing: ${name}`);
  };
  sameAsRecorded('function', ours.map((f) => [f.signature, sourceHash(f.source)]), recorded.functions);
  sameAsRecorded('trigger', catalog.triggers.map((t) => [t.name, normaliseTimescale(t.definition)]), recorded.triggers);
  sameAsRecorded('view', catalog.views.map((v) => [v.name, normaliseTimescale(v.definition)]), recorded.views);
  for (const trigger of catalog.triggers) if (trigger.enabled !== 'O') problems.push(`trigger ${trigger.name} is not enabled (${trigger.enabled})`);
  compare('extension function executable by PUBLIC', catalog.publicExtensionFunctions, extensionFunctions);

  // Columns
  for (const column of catalog.columns) {
    const where = `${column.table}.${column.column}`;
    const problem = notSecret[where] === undefined ? plainSecretProblem(column) : null;
    if (problem !== null) problems.push(problem);
    if (/^time.* with time zone$/.test(column.type) && column.type !== 'timestamp(3) with time zone') {
      problems.push(`column ${where} is ${column.type}, not timestamptz(3): JavaScript has milliseconds`);
    }
    if (column.type.endsWith('without time zone') && column.type.startsWith('timestamp')) problems.push(`column ${where} has no time zone`);
  }
  for (const where of Object.keys(notSecret)) {
    if (!catalog.columns.some((c) => `${c.table}.${c.column}` === where)) problems.push(`column of notSecret missing: ${where}`);
  }

  // Roles
  const product: readonly string[] = PRODUCT_ROLES;
  compare('role', catalog.roles.map((r) => r.name), product);
  for (const role of catalog.roles) {
    const bypass = role.name === 'dozor_system';
    // dozor_stats owns functions and is never a session: nobody can log in as it
    const login = role.name !== 'dozor_stats';
    if (role.super || role.createrole || role.createdb || role.replication) problems.push(`role ${role.name} has too many attributes`);
    if (role.bypass !== bypass) problems.push(`role ${role.name}: BYPASSRLS is ${role.bypass}`);
    if (role.login !== login) problems.push(`role ${role.name}: LOGIN is ${role.login}`);
    if (role.config !== null && role.config.length > 0) problems.push(`role ${role.name} has settings of its own`);
  }
  const membership = (m: Catalog['memberships'][number]): string => `${m.role} > ${m.member} admin=${m.admin} inherit=${m.inherit} set=${m.set}`;
  const productMemberships = catalog.memberships.filter((m) => product.includes(m.member) || product.includes(m.role));
  for (const m of productMemberships) {
    if (membership(m) === STATS_MEMBERSHIP) continue;
    problems.push(`role ${m.member} is a member of ${m.role}${m.role === 'dozor_stats' && m.member === 'dozor_owner' ? ` with other options: ${membership(m)}` : ''}`);
  }
  if (!productMemberships.some((m) => membership(m) === STATS_MEMBERSHIP)) problems.push(`membership missing: ${STATS_MEMBERSHIP}`);
  for (const s of catalog.roleSettings) {
    if (s.settings.some((setting) => /^(?:app\.|row_security|role|session_authorization|search_path)/.test(setting))) {
      problems.push(`settings of role ${s.role} in this database`);
    }
  }

  // Default privileges, schemas, database
  compare(
    'default privilege',
    catalog.defaultPrivileges.map((d) => `${d.owner} ${d.schema} ${d.type} ${d.grantee} ${d.privilege}`),
    ['dozor_owner  f dozor_owner EXECUTE'],
  );
  compare(
    'schema right',
    catalog.schemaRights.map((s) => `${s.schema} ${s.grantee} ${s.privilege}`),
    ['public dozor_app USAGE', 'public dozor_system USAGE', 'public dozor_operator USAGE', 'public dozor_stats USAGE'],
  );
  compare(
    'database right',
    catalog.databaseRights.map((d) => `${d.grantee} ${d.privilege}`),
    ['dozor_app CONNECT', 'dozor_system CONNECT', 'dozor_operator CONNECT'],
  );
  return problems;
}

/** Tables of the frame and of sequelize-cli: they are not made by a migration. */
const FRAME = "'^(SequelizeMeta|migration_marks)'";
/** The same anywhere in a qualified name or an identity. */
const FRAME_ANYWHERE = "'(SequelizeMeta|migration_marks)'";
/** FirstNormalObjectId of Postgres: every object below it was made by initdb. */
const FIRST_NORMAL_OID = 16384;

/**
 * A hypertable of Timescale by a name that survives a rollback: a materialized one by its continuous aggregate, a compressed one by
 * the hypertable it compresses. Their own names carry ids of Timescale (normaliseTimescale makes them N, so they could not be told apart).
 */
const HYPERTABLE_NAMES = `WITH ht AS (
      SELECT h.id, coalesce('cagg ' || a.user_view_schema || '.' || a.user_view_name, 'compressed ' || p.schema_name || '.' || p.table_name,
                            h.schema_name || '.' || h.table_name) AS name
        FROM _timescaledb_catalog.hypertable h
        LEFT JOIN _timescaledb_catalog.continuous_agg a ON a.mat_hypertable_id = h.id
        LEFT JOIN _timescaledb_catalog.hypertable p ON p.compressed_hypertable_id = h.id)`;
/**
 * Settings and policies of Timescale, whole rows of its catalog without their ids (Timescale numbers them with sequences that no
 * rollback resets) and with the hypertables by name: a new field of a later version shows up by itself. The jobs of the policies
 * (retention, compression, refresh of an aggregate) with their schedule and config; the jobs of Timescale itself have no hypertable.
 * Chunks and their settings are data: dumpCatalog leaves them out by name.
 */
const TIMESCALE = [
  `${HYPERTABLE_NAMES}
   SELECT 'timescale hypertable ' || concat_ws(' ', ht.name, (to_jsonb(h) - 'id' - 'schema_name' - 'table_name' - 'associated_table_prefix'
            - 'compressed_hypertable_id')::text, 'compressed ' || coalesce((SELECT c.name FROM ht c WHERE c.id = h.compressed_hypertable_id), '-')) AS line
     FROM _timescaledb_catalog.hypertable h JOIN ht ON ht.id = h.id`,
  `${HYPERTABLE_NAMES}
   SELECT 'timescale dimension ' || concat_ws(' ', ht.name, (to_jsonb(d) - 'id' - 'hypertable_id')::text) AS line
     FROM _timescaledb_catalog.dimension d JOIN ht ON ht.id = d.hypertable_id`,
  `SELECT 'timescale compression ' || concat_ws(' ', s.relid::text, (to_jsonb(s) - 'relid')::text) AS line FROM _timescaledb_catalog.compression_settings s`,
  `${HYPERTABLE_NAMES}
   SELECT 'timescale cagg ' || concat_ws(' ', a.user_view_schema || '.' || a.user_view_name, 'of ' || coalesce(r.name, '-'), 'parent ' || coalesce(m.name, '-'),
            (to_jsonb(a) - 'mat_hypertable_id' - 'raw_hypertable_id' - 'parent_mat_hypertable_id')::text) AS line
     FROM _timescaledb_catalog.continuous_agg a LEFT JOIN ht r ON r.id = a.raw_hypertable_id LEFT JOIN ht m ON m.id = a.parent_mat_hypertable_id`,
  `${HYPERTABLE_NAMES}
   SELECT 'timescale job ' || concat_ws(' ', 'on ' || ht.name, (to_jsonb(b) - 'id' - 'application_name' - 'hypertable_id' - 'config')::text,
            coalesce(b.config - 'hypertable_id' - 'mat_hypertable_id', 'null'::jsonb)::text) AS line
     FROM _timescaledb_config.bgw_job b LEFT JOIN ht ON ht.id = b.hypertable_id`,
];

/**
 * A text form of the whole schema without oids, to compare before and after: one line per object, sorted. Relations, columns,
 * constraints, indexes, policies, triggers, functions with every attribute, aggregates, types, enum labels in their order, domains
 * with their constraints, sequence options and owners, comments, rights, rules, extensions, event triggers, and the settings and
 * policies of Timescale. Not in it: storage and statistics settings of columns, extended statistics, casts, operators,
 * collations, ranges, publications, security labels, comments of roles, row data.
 */
export async function dumpCatalog(client: Client): Promise<string[]> {
  const queries = [
    `SELECT 'relation ' || concat_ws(' ', n.nspname, c.relname, c.relkind, pg_get_userbyid(c.relowner), c.relrowsecurity, c.relforcerowsecurity,
            c.relpersistence, c.relacl::text, c.reloptions::text) AS line
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S', 'c') AND ${userSchema('n.nspname')} AND ${notExtension('pg_class', 'c.oid')}
        AND c.relname !~ ${FRAME}`,
    `SELECT 'column ' || concat_ws(' ', n.nspname, c.relname, t.attnum, t.attname, format_type(t.atttypid, t.atttypmod), t.attnotnull,
            t.attidentity, t.attgenerated, t.attisdropped, t.attcollation::regcollation, t.attacl::text, pg_get_expr(d.adbin, d.adrelid)) AS line
       FROM pg_attribute t JOIN pg_class c ON c.oid = t.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
       LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = t.attnum
      WHERE t.attnum > 0 AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'c') AND ${userSchema('n.nspname')}
        AND ${notExtension('pg_class', 'c.oid')} AND c.relname !~ ${FRAME}`,
    `SELECT 'constraint ' || concat_ws(' ', conrelid::regclass, conname, contype, condeferrable, convalidated, pg_get_constraintdef(oid)) AS line
       FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND conrelid <> 0 AND conrelid::regclass::text !~ ${FRAME_ANYWHERE}`,
    `SELECT 'index ' || pg_get_indexdef(i.indexrelid) AS line FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace WHERE ${userSchema('n.nspname')} AND c.relname !~ ${FRAME} AND ${notExtension('pg_class', 'c.oid')}`,
    `SELECT 'policy ' || concat_ws(' ', tablename, policyname, permissive, roles::text, cmd, qual, with_check) AS line FROM pg_policies`,
    `SELECT 'trigger ' || concat_ws(' ', pg_get_triggerdef(t.oid), t.tgenabled) AS line FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace WHERE NOT t.tgisinternal AND n.nspname = 'public'`,
    // Every attribute of a function, a NULL as '-' (concat_ws drops a NULL, and the fields after it would move).
    `SELECT 'function ' || concat_ws(' ', p.oid::regprocedure, pg_get_userbyid(p.proowner), p.prokind, l.lanname, p.prosecdef, p.provolatile,
            p.proisstrict, p.proleakproof, p.proparallel, p.procost, p.prorows, p.proretset, p.prosupport::regproc,
            'args(' || pg_get_function_arguments(p.oid) || ')', 'returns(' || coalesce(pg_get_function_result(p.oid), '-') || ')',
            coalesce(p.proconfig::text, '-'), coalesce(p.proacl::text, '-'), md5(p.prosrc), coalesce(md5(p.probin), '-')) AS line
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace JOIN pg_language l ON l.oid = p.prolang
      WHERE ${userSchema('n.nspname')} AND ${notExtension('pg_proc', 'p.oid')}`,
    `SELECT 'aggregate ' || p.oid::regprocedure || ' ' || (${AGGREGATE_FIELDS}) AS line
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE p.prokind = 'a' AND ${userSchema('n.nspname')} AND ${notExtension('pg_proc', 'p.oid')}`,
    `SELECT 'type ' || concat_ws(' ', n.nspname, t.typname, t.typtype, t.typacl::text) AS line
       FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE n.nspname = 'public' AND ${notExtension('pg_type', 't.oid')} AND t.typname !~ '(SequelizeMeta|migration_marks)'
        AND NOT EXISTS (SELECT 1 FROM pg_type e WHERE e.typarray = t.oid AND NOT ${notExtension('pg_type', 'e.oid')})`,
    // The labels of an enum in their order; the sort numbers themselves are not printed (ADD VALUE BEFORE makes fractions).
    `SELECT 'enum ' || concat_ws(' ', n.nspname, t.typname,
            coalesce((SELECT array_agg(e.enumlabel ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid = t.oid)::text, '{}')) AS line
       FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE t.typtype = 'e' AND ${userSchema('n.nspname')} AND ${notExtension('pg_type', 't.oid')}`,
    `SELECT 'domain ' || concat_ws(' ', n.nspname, t.typname, format_type(t.typbasetype, t.typtypmod), t.typnotnull, t.typcollation::regcollation,
            coalesce(t.typdefault, '-'), coalesce(t.typacl::text, '-')) AS line
       FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE t.typtype = 'd' AND ${userSchema('n.nspname')} AND ${notExtension('pg_type', 't.oid')}`,
    `SELECT 'domain constraint ' || concat_ws(' ', n.nspname, t.typname, k.conname, k.contype, k.condeferrable, k.convalidated, pg_get_constraintdef(k.oid)) AS line
       FROM pg_constraint k JOIN pg_type t ON t.oid = k.contypid JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE k.contypid <> 0 AND ${userSchema('n.nspname')} AND ${notExtension('pg_type', 't.oid')}`,
    // Options of a sequence and the column it belongs to (OWNED BY: a, identity: i). Its current value is data.
    `SELECT 'sequence ' || concat_ws(' ', n.nspname, c.relname, s.seqtypid::regtype, s.seqstart, s.seqincrement, s.seqmin, s.seqmax, s.seqcache,
            s.seqcycle, coalesce((SELECT string_agg('owned ' || d.deptype::text || ' ' || d.refobjid::regclass::text || '.' || a.attname, ' ')
                                    FROM pg_depend d JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
                                   WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.refclassid = 'pg_class'::regclass
                                     AND d.deptype IN ('a', 'i')), 'owned none')) AS line
       FROM pg_sequence s JOIN pg_class c ON c.oid = s.seqrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE ${userSchema('n.nspname')} AND ${notExtension('pg_class', 'c.oid')} AND c.relname !~ ${FRAME}`,
    // Comments of every object a database makes after initdb, and of every schema, by the identity of the object (no oid). The objects of
    // initdb itself (oid below FirstNormalObjectId) belong to the superuser: no migration can comment on them.
    `SELECT 'comment ' || concat_ws(' ', o.type, o.identity, quote_literal(d.description)) AS line
       FROM pg_description d, pg_identify_object(d.classoid, d.objoid, d.objsubid) o
      WHERE (d.objoid >= ${FIRST_NORMAL_OID} OR d.classoid = 'pg_namespace'::regclass)
        AND (o.schema IS NULL OR ${userSchema('o.schema')}) AND o.identity !~ ${FRAME_ANYWHERE}`,
    `SELECT 'comment database ' || quote_literal(d.description) AS line FROM pg_shdescription d
      WHERE d.classoid = 'pg_database'::regclass AND d.objoid = (SELECT oid FROM pg_database WHERE datname = current_database())`,
    `SELECT 'default ' || concat_ws(' ', pg_get_userbyid(defaclrole), defaclnamespace::regnamespace, defaclobjtype, defaclacl::text) AS line FROM pg_default_acl`,
    `SELECT 'schema ' || concat_ws(' ', nspname, pg_get_userbyid(nspowner), nspacl::text) AS line FROM pg_namespace WHERE nspname !~ '^pg_(toast|temp)'`,
    `SELECT 'database ' || concat_ws(' ', pg_get_userbyid(datdba), datacl::text) AS line FROM pg_database WHERE datname = current_database()`,
    `SELECT 'rule ' || pg_get_ruledef(r.oid) AS line FROM pg_rewrite r JOIN pg_class c ON c.oid = r.ev_class
       JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND ${notExtension('pg_class', 'c.oid')}`,
    `SELECT 'extension ' || concat_ws(' ', extname, extversion, extnamespace::regnamespace) AS line FROM pg_extension`,
    `SELECT 'event trigger ' || evtname AS line FROM pg_event_trigger e WHERE ${notExtension('pg_event_trigger', 'e.oid')}`,
  ];
  const { rows: timescale } = await client.query(`SELECT 1 FROM pg_extension WHERE extname = 'timescaledb'`);
  if (timescale.length > 0) queries.push(...TIMESCALE);
  const lines: string[] = [];
  for (const query of queries) {
    const { rows } = await client.query<{ line: string }>(query);
    // A chunk is data: how many there are depends on the rows. Their rights are checked by checkCatalog.
    lines.push(...rows.map((row) => normaliseTimescale(row.line)).filter((line) => !/\b(?:_hyper|compress_hyper)_N_N_\w*chunk/.test(line)));
  }
  return lines.sort();
}
