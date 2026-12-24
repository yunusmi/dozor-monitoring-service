// An area is one directory of models (src/models/<area>). Everything the tests compare with the database comes from its `area.ts`, found by
// directory: a new area (T-023) adds tables, views, sequences, models, closed lists, migrations and rows without touching another file.
import type { Model, ModelStatic, Sequelize } from 'sequelize';

export type Columns = 'all' | readonly string[];
export interface Grants {
  readonly select?: Columns;
  readonly insert?: Columns;
  readonly update?: Columns;
  readonly delete?: true;
}
export interface PolicyAccess {
  readonly command: 'ALL' | 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE';
  /** Settings that the USING and WITH CHECK expressions must read: a policy without its context is an open door. */
  readonly settings: readonly string[];
  /** The role of the policy: dozor_app unless it is given. dozor_operator only on the tables of the operator (Q-98, T-197). */
  readonly role?: 'dozor_operator';
}
export interface TableAccess {
  readonly policies: Readonly<Record<string, PolicyAccess>>;
  readonly app: Grants;
  readonly system: Grants;
  /** Rights of dozor_operator, the role of the admin API (Q-98): only on the tables of the operator, never on a table of a company. */
  readonly operator?: Grants;
  /** The column the isolation tests compare with the context: `org_id` or `user_id` unless it is given. */
  readonly key?: string;
}
export interface ViewAccess {
  readonly app: Grants;
  readonly system: Grants;
  /** The column the isolation tests compare with the company, `org_id` unless it is given. */
  readonly key?: string;
}
export type SequencePrivilege = 'USAGE' | 'SELECT' | 'UPDATE';

export interface AreaAccess {
  readonly tables: Readonly<Record<string, TableAccess>>;
  /**
   * The only tables without RLS, each with the reason. A table that is also in `tables` has the grants given there, but never one for
   * dozor_app (a hypertable, Q-49); one that is only here has none at all.
   */
  readonly withoutRls: Readonly<Record<string, string>>;
  /** Functions of the product. Nobody but the owner may execute them (a trigger function needs no grant). */
  readonly functions: readonly string[];
  readonly views?: Readonly<Record<string, ViewAccess>>;
  /** Sequences (bigserial, identity), with the privileges of the two roles. */
  readonly sequences?: Readonly<Record<string, { readonly app: readonly SequencePrivilege[]; readonly system: readonly SequencePrivilege[] }>>;
  /** `table.column` with the reason why a column with the name of a secret may be plain text. */
  readonly notSecret?: Readonly<Record<string, string>>;
  /** Names of unique indexes that span companies, with the reason. */
  readonly globalUnique?: Readonly<Record<string, string>>;
  /** Other schemas with relations of the product, for example the chunks of a hypertable. */
  readonly otherSchemas?: readonly string[];
  /**
   * Grants there, as `schema.name PRIVILEGE role` with the numbers of Timescale replaced by N (it copies the grants of a hypertable to chunks
   * with generated names). A grant for dozor_app or PUBLIC is a problem even when it is listed.
   */
  readonly otherGrants?: readonly string[];
  /**
   * Q-98: the reviewed aggregate functions, by signature. Each is SECURITY DEFINER, owned by dozor_stats, with a pinned search_path, and
   * executable by dozor_operator only. Any other SECURITY DEFINER function, or any other function of dozor_stats, is a problem.
   */
  readonly definers?: readonly string[];
  /**
   * Q-98: the columns dozor_stats may SELECT, by table: exactly the tables the functions of `definers` read. Each of them has exactly one
   * policy TO dozor_stats, `stats_read`, FOR SELECT. dozor_stats has no other right and no other policy.
   */
  readonly statsReads?: Readonly<Record<string, readonly string[]>>;
}

/** What was seen in the catalog when the migration was written, not computed again: a wider policy or a weaker trigger is a difference. */
export interface Recorded {
  /** `table.policy`: USING and WITH CHECK as Postgres prints them. */
  readonly policies: Readonly<Record<string, { readonly using: string | null; readonly check: string | null }>>;
  /** Signature: SHA-256 of the source. */
  readonly functions: Readonly<Record<string, string>>;
  /** `table.trigger`: the definition as Postgres prints it. */
  readonly triggers: Readonly<Record<string, string>>;
  /** View: the definition as Postgres prints it. */
  readonly views: Readonly<Record<string, string>>;
}

export type Query = (sql: string, values?: readonly unknown[]) => Promise<Record<string, unknown>[]>;
export interface CompanyIds {
  readonly orgId: string;
  readonly userId: string;
  readonly envId: string;
  readonly serviceId: string;
  readonly checkId: string;
  readonly agentId: string;
}

export interface Area {
  readonly access: AreaAccess;
  readonly recorded: Recorded;
  /** SHA-256 of the steps of every migration file of the area: an applied migration never changes, also not through a shared helper. */
  readonly migrations: Readonly<Record<string, string>>;
  readonly defineModels: (sequelize: Sequelize) => Readonly<Record<string, ModelStatic<Model>>>;
  /** Closed lists of the CHECK constraints: `table.column`. */
  readonly columnValues: Readonly<Record<string, readonly string[]>>;
  /** NOT NULL columns the database fills, without a default in the model. */
  readonly filledByDatabase: readonly string[];
  /**
   * At least one row in every table of the area for a company and for an account: the isolation tests run over every declared table, and a
   * table without rows is red. `core` makes its rows itself.
   */
  readonly fixture?: {
    readonly company: (query: Query, ids: CompanyIds) => Promise<void>;
    readonly account: (query: Query, userId: string) => Promise<void>;
  };
}

export function mergeAreas(areas: readonly Area[]): AreaAccess {
  const all = areas.map((area) => area.access);
  const record = <T>(pick: (access: AreaAccess) => Readonly<Record<string, T>> | undefined): Record<string, T> =>
    Object.fromEntries(all.flatMap((access) => Object.entries(pick(access) ?? {})));
  return {
    tables: record((a) => a.tables),
    withoutRls: record((a) => a.withoutRls),
    functions: all.flatMap((a) => a.functions),
    views: record((a) => a.views),
    sequences: record((a) => a.sequences),
    notSecret: record((a) => a.notSecret),
    globalUnique: record((a) => a.globalUnique),
    otherSchemas: all.flatMap((a) => a.otherSchemas ?? []),
    otherGrants: all.flatMap((a) => a.otherGrants ?? []),
    definers: all.flatMap((a) => a.definers ?? []),
    statsReads: record((a) => a.statsReads),
  };
}

export function mergeRecorded(areas: readonly Area[]): Recorded {
  const record = <T>(pick: (recorded: Recorded) => Readonly<Record<string, T>>): Record<string, T> =>
    Object.fromEntries(areas.flatMap((area) => Object.entries(pick(area.recorded))));
  return {
    policies: record((r) => r.policies),
    functions: record((r) => r.functions),
    triggers: record((r) => r.triggers),
    views: record((r) => r.views),
  };
}
