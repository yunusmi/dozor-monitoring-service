// Reads pg_catalog and compares it with the declared matrix (`src/models/*/access.ts`). Everything that is not declared is a problem:
// a relation, a grant, a policy, a function, a default privilege, a role membership. Used by the integration tests.
import type { Client } from 'pg';
import { EXTENSION_FUNCTIONS } from './extension-functions.ts';

export type Columns = 'all' | readonly string[];
export interface Grants {
  readonly select?: Columns;
  readonly insert?: Columns;
  readonly update?: Columns;
  readonly delete?: true;
}
export interface PolicyAccess {
  readonly command: 'ALL' | 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE';
  /** Settings that the USING and WITH CHECK expressions together must read: a policy without its context is an open door. */
  readonly settings: readonly string[];
}
export interface TableAccess {
  readonly policies: Readonly<Record<string, PolicyAccess>>;
  readonly app: Grants;
  readonly system: Grants;
}
export interface AreaAccess {
  readonly tables: Readonly<Record<string, TableAccess>>;
  /** The only tables without RLS, each with the reason. No grant to anybody. */
  readonly withoutRls: Readonly<Record<string, string>>;
  /** Functions of the product. Nobody but the owner may execute them (a trigger function needs no grant). */
  readonly functions: readonly string[];
  /** Views: every one is declared, with the grants of the two roles (T-023). */
  readonly views?: Readonly<Record<string, { readonly app: Grants; readonly system: Grants }>>;
  /** Other schemas with relations of the product, for example the chunks of a hypertable. No grants there either. */
  readonly otherSchemas?: readonly string[];
}

export const PRODUCT_ROLES = ['dozor_owner', 'dozor_app', 'dozor_system'] as const;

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
}
export interface ColumnRow {
  table: string;
  column: string;
  type: string;
  checks: string | null;
}
export interface RoleRow {
  name: string;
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
  publicExtensionFunctions: string[];
  columns: ColumnRow[];
  roles: RoleRow[];
  memberships: { role: string; member: string }[];
  defaultPrivileges: { owner: string; schema: string; type: string; grantee: string; privilege: string }[];
  schemaRights: { schema: string; grantee: string; privilege: string }[];
  databaseRights: { grantee: string; privilege: string }[];
  roleSettings: { role: string; settings: string[] }[];
}

const notExtension = (classid: string, oid: string): string =>
  `NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.classid = '${classid}'::regclass AND d.objid = ${oid} AND d.deptype = 'e')`;
const userSchema = (column: string): string => `${column} NOT IN ('pg_catalog', 'information_schema') AND ${column} !~ '^pg_(toast|temp)'`;
const grantee = (column: string): string => `CASE ${column} WHEN 0 THEN 'PUBLIC' ELSE pg_get_userbyid(${column})::text END`;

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
         AND (${notExtension('pg_class', 'c.oid')} OR pg_get_userbyid(a.grantee) IN ('dozor_owner', 'dozor_app', 'dozor_system'))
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
             (SELECT coalesce(array_agg(${grantee('a.grantee')} ORDER BY 1), '{}')
                FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE a.grantee <> p.proowner) AS executors
        FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       WHERE ${userSchema('n.nspname')} AND ${notExtension('pg_proc', 'p.oid')} ORDER BY 1`),
    publicExtensionFunctions: (
      await rows<{ f: string }>(`
      SELECT n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS f
        FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       WHERE ${userSchema('n.nspname')} AND NOT ${notExtension('pg_proc', 'p.oid')}
         AND EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                      WHERE a.grantee = 0 OR pg_get_userbyid(a.grantee) IN ('dozor_app', 'dozor_system'))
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
      SELECT rolname::text AS name, rolsuper AS super, rolbypassrls AS bypass, rolcreaterole AS createrole, rolcreatedb AS createdb,
             rolreplication AS replication, rolconfig AS config
        FROM pg_catalog.pg_roles WHERE rolname IN ('dozor_owner', 'dozor_app', 'dozor_system') ORDER BY 1`),
    memberships: await rows<{ role: string; member: string }>(`
      SELECT pg_get_userbyid(m.roleid)::text AS role, pg_get_userbyid(m.member)::text AS member FROM pg_catalog.pg_auth_members m ORDER BY 1, 2`),
    defaultPrivileges: await rows<Catalog['defaultPrivileges'][number]>(`
      SELECT pg_get_userbyid(d.defaclrole)::text AS owner, coalesce(n.nspname::text, '') AS schema, d.defaclobjtype::text AS type,
             ${grantee('a.grantee')} AS grantee, a.privilege_type AS privilege
        FROM pg_catalog.pg_default_acl d LEFT JOIN pg_catalog.pg_namespace n ON n.oid = d.defaclnamespace, aclexplode(d.defaclacl) a
       ORDER BY 1, 2, 3, 4, 5`),
    schemaRights: await rows<Catalog['schemaRights'][number]>(`
      SELECT n.nspname::text AS schema, ${grantee('a.grantee')} AS grantee, a.privilege_type AS privilege
        FROM pg_catalog.pg_namespace n, aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) a
       WHERE a.grantee <> n.nspowner AND (n.nspname = 'public' OR pg_get_userbyid(a.grantee) IN ('dozor_owner', 'dozor_app', 'dozor_system'))
       ORDER BY 1, 2, 3`),
    databaseRights: await rows<Catalog['databaseRights'][number]>(`
      SELECT ${grantee('a.grantee')} AS grantee, a.privilege_type AS privilege
        FROM pg_catalog.pg_database b, aclexplode(coalesce(b.datacl, acldefault('d', b.datdba))) a
       WHERE b.datname = current_database() AND a.grantee <> b.datdba ORDER BY 1, 2`),
    roleSettings: await rows<Catalog['roleSettings'][number]>(`
      SELECT coalesce(pg_get_userbyid(nullif(s.setrole, 0))::text, 'ALL') AS role, s.setconfig AS settings
        FROM pg_catalog.pg_db_role_setting s
       WHERE (s.setdatabase = 0 OR s.setdatabase = (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database()))
         AND (s.setrole = 0 OR pg_get_userbyid(s.setrole) IN ('dozor_owner', 'dozor_app', 'dozor_system'))`),
  };
}

export function mergeAreas(areas: readonly AreaAccess[]): AreaAccess {
  return {
    tables: Object.fromEntries(areas.flatMap((area) => Object.entries(area.tables))),
    withoutRls: Object.fromEntries(areas.flatMap((area) => Object.entries(area.withoutRls))),
    functions: areas.flatMap((area) => area.functions),
    views: Object.fromEntries(areas.flatMap((area) => Object.entries(area.views ?? {}))),
    otherSchemas: areas.flatMap((area) => area.otherSchemas ?? []),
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
export function checkCatalog(catalog: Catalog, area: AreaAccess, extensionFunctions: readonly string[] = EXTENSION_FUNCTIONS): string[] {
  const problems: string[] = [];
  const compare = (what: string, actual: readonly string[], expected: readonly string[]): void => {
    const have = new Set(actual);
    const want = new Set(expected);
    for (const item of have) if (!want.has(item)) problems.push(`${what} not declared: ${item}`);
    for (const item of want) if (!have.has(item)) problems.push(`${what} missing: ${item}`);
  };
  const other = area.otherSchemas ?? [];
  const views = area.views ?? {};

  // Relations
  const declared = [...Object.keys(area.tables), ...Object.keys(area.withoutRls), ...Object.keys(views)].map((name) => `public.${name}`);
  compare('relation', catalog.relations.filter((r) => !other.includes(r.schema)).map((r) => `${r.schema}.${r.name}`), declared);
  for (const relation of catalog.relations) {
    const name = `${relation.schema}.${relation.name}`;
    if (relation.owner !== 'dozor_owner') problems.push(`${name} is owned by ${relation.owner}`);
    if (relation.schema !== 'public') continue;
    const isView = views[relation.name] !== undefined;
    if (!isView && !['r', 'p'].includes(relation.kind)) problems.push(`${name} is not a table (kind ${relation.kind})`);
    if (isView && relation.kind !== 'v') problems.push(`${name} is not a plain view (kind ${relation.kind})`);
    if (isView || area.withoutRls[relation.name] !== undefined) continue;
    if (!relation.rls) problems.push(`${name} has no ENABLE ROW LEVEL SECURITY`);
    if (!relation.force) problems.push(`${name} has no FORCE ROW LEVEL SECURITY`);
  }

  // Grants
  const expected = [
    ...Object.entries(area.tables).flatMap(([name, t]) => [
      ...expectedGrants('public', name, 'dozor_app', t.app),
      ...expectedGrants('public', name, 'dozor_system', t.system),
    ]),
    ...Object.entries(views).flatMap(([name, v]) => [
      ...expectedGrants('public', name, 'dozor_app', v.app),
      ...expectedGrants('public', name, 'dozor_system', v.system),
    ]),
  ];
  const grantName = (g: GrantRow): string => `${g.schema}.${g.name}${g.column === null ? '' : `(${g.column})`} ${g.privilege} ${g.grantee}`;
  compare('grant', catalog.grants.map(grantName), expected);
  for (const grant of catalog.grants) if (grant.grantable) problems.push(`grant option: ${grantName(grant)}`);

  // Policies
  compare(
    'policy',
    catalog.policies.map((p) => `${p.table}.${p.name} ${p.command}`),
    Object.entries(area.tables).flatMap(([table, t]) => Object.entries(t.policies).map(([name, p]) => `${table}.${name} ${p.command}`)),
  );
  for (const policy of catalog.policies) {
    const name = `${policy.table}.${policy.name}`;
    const reads = policy.command !== 'INSERT';
    const writes = policy.command === 'ALL' || policy.command === 'INSERT' || policy.command === 'UPDATE';
    if (policy.roles.join() !== 'dozor_app') problems.push(`policy ${name} is for ${policy.roles.join(', ')}`);
    if (policy.permissive !== 'PERMISSIVE') problems.push(`policy ${name} is ${policy.permissive}`);
    if (reads && policy.using === null) problems.push(`policy ${name} has no USING`);
    if (writes && policy.check === null) problems.push(`policy ${name} has no WITH CHECK`);
    if (policy.using !== null && policy.check !== null && policy.using !== policy.check) problems.push(`policy ${name}: USING and WITH CHECK differ`);
    for (const expression of [policy.using, policy.check]) {
      for (const setting of area.tables[policy.table]?.policies[policy.name]?.settings ?? []) {
        if (expression !== null && !expression.includes(`current_setting('${setting}'`)) problems.push(`policy ${name} does not read ${setting}`);
      }
    }
  }

  // Functions
  compare('function', catalog.functions.filter((f) => !other.includes(f.schema)).map((f) => f.signature), area.functions);
  for (const fn of catalog.functions) {
    if (fn.executors.length > 0) problems.push(`function ${fn.signature} is executable by ${fn.executors.join(', ')}`);
    if (fn.definer) problems.push(`function ${fn.signature} is SECURITY DEFINER`);
    if (fn.owner !== 'dozor_owner') problems.push(`function ${fn.signature} is owned by ${fn.owner}`);
    if (fn.config?.some((c) => c.startsWith('search_path=')) !== true) problems.push(`function ${fn.signature} has no pinned search_path`);
  }
  compare('extension function executable by PUBLIC', catalog.publicExtensionFunctions, extensionFunctions);

  // Columns
  for (const column of catalog.columns) {
    const problem = plainSecretProblem(column);
    if (problem !== null) problems.push(problem);
  }

  // Roles
  const product: readonly string[] = PRODUCT_ROLES;
  compare('role', catalog.roles.map((r) => r.name), product);
  for (const role of catalog.roles) {
    const bypass = role.name === 'dozor_system';
    if (role.super || role.createrole || role.createdb || role.replication) problems.push(`role ${role.name} has too many attributes`);
    if (role.bypass !== bypass) problems.push(`role ${role.name}: BYPASSRLS is ${role.bypass}`);
    if (role.config !== null && role.config.length > 0) problems.push(`role ${role.name} has settings of its own`);
  }
  for (const m of catalog.memberships) {
    if (product.includes(m.member) || product.includes(m.role)) problems.push(`role ${m.member} is a member of ${m.role}`);
  }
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
    ['public dozor_app USAGE', 'public dozor_system USAGE'],
  );
  compare(
    'database right',
    catalog.databaseRights.map((d) => `${d.grantee} ${d.privilege}`),
    ['dozor_app CONNECT', 'dozor_system CONNECT'],
  );
  return problems;
}

/** A text form of the whole schema without oids, to compare before and after. SequelizeMeta belongs to sequelize-cli. */
export async function dumpCatalog(client: Client): Promise<string[]> {
  const queries = [
    `SELECT 'relation ' || concat_ws(' ', n.nspname, c.relname, c.relkind, pg_get_userbyid(c.relowner), c.relrowsecurity, c.relforcerowsecurity,
            c.relpersistence, c.relacl::text, c.reloptions::text) AS line
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S', 'c') AND ${userSchema('n.nspname')} AND ${notExtension('pg_class', 'c.oid')}
        AND c.relname !~ '^SequelizeMeta'`,
    `SELECT 'column ' || concat_ws(' ', n.nspname, c.relname, t.attnum, t.attname, format_type(t.atttypid, t.atttypmod), t.attnotnull,
            t.attidentity, t.attgenerated, t.attisdropped, t.attcollation::regcollation, t.attacl::text, pg_get_expr(d.adbin, d.adrelid)) AS line
       FROM pg_attribute t JOIN pg_class c ON c.oid = t.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
       LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = t.attnum
      WHERE t.attnum > 0 AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'c') AND ${userSchema('n.nspname')} AND ${notExtension('pg_class', 'c.oid')} AND c.relname !~ '^SequelizeMeta'`,
    `SELECT 'constraint ' || concat_ws(' ', conrelid::regclass, conname, contype, condeferrable, convalidated, pg_get_constraintdef(oid)) AS line
       FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND conrelid <> 0 AND conrelid::regclass::text !~ 'SequelizeMeta'`,
    `SELECT 'index ' || pg_get_indexdef(i.indexrelid) AS line FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace WHERE ${userSchema('n.nspname')} AND c.relname !~ '^SequelizeMeta' AND ${notExtension('pg_class', 'c.oid')}`,
    `SELECT 'policy ' || concat_ws(' ', tablename, policyname, permissive, roles::text, cmd, qual, with_check) AS line FROM pg_policies`,
    `SELECT 'trigger ' || concat_ws(' ', pg_get_triggerdef(t.oid), t.tgenabled) AS line FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace WHERE NOT t.tgisinternal AND n.nspname = 'public'`,
    `SELECT 'function ' || concat_ws(' ', p.oid::regprocedure, pg_get_userbyid(p.proowner), p.prosecdef, p.provolatile, p.proconfig::text,
            p.proacl::text, md5(p.prosrc)) AS line
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE ${userSchema('n.nspname')} AND ${notExtension('pg_proc', 'p.oid')}`,
    `SELECT 'type ' || concat_ws(' ', n.nspname, t.typname, t.typtype, t.typacl::text) AS line
       FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE n.nspname = 'public' AND ${notExtension('pg_type', 't.oid')} AND t.typname !~ 'SequelizeMeta'
        AND NOT EXISTS (SELECT 1 FROM pg_type e WHERE e.typarray = t.oid AND NOT ${notExtension('pg_type', 'e.oid')})`,
    `SELECT 'default ' || concat_ws(' ', pg_get_userbyid(defaclrole), defaclnamespace::regnamespace, defaclobjtype, defaclacl::text) AS line FROM pg_default_acl`,
    `SELECT 'schema ' || concat_ws(' ', nspname, pg_get_userbyid(nspowner), nspacl::text) AS line FROM pg_namespace WHERE nspname !~ '^pg_(toast|temp)'`,
    `SELECT 'database ' || concat_ws(' ', pg_get_userbyid(datdba), datacl::text) AS line FROM pg_database WHERE datname = current_database()`,
    `SELECT 'rule ' || pg_get_ruledef(r.oid) AS line FROM pg_rewrite r JOIN pg_class c ON c.oid = r.ev_class
       JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND ${notExtension('pg_class', 'c.oid')}`,
    `SELECT 'extension ' || concat_ws(' ', extname, extversion, extnamespace::regnamespace) AS line FROM pg_extension`,
    `SELECT 'event trigger ' || evtname AS line FROM pg_event_trigger e WHERE ${notExtension('pg_event_trigger', 'e.oid')}`,
  ];
  const lines: string[] = [];
  for (const query of queries) {
    const { rows } = await client.query<{ line: string }>(query);
    lines.push(...rows.map((row) => row.line));
  }
  return lines.sort();
}
