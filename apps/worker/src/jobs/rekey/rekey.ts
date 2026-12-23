// Re-encryption of the stored envelopes under the active key of ENCRYPTION_KEY (T-436): step 3 of the rotation described in
// packages/crypto/src/keyring/keyring.ts and infra/prod/README.md section 9. Run by `./dozor.sh rotate-key` (main.ts here), never by
// the worker process itself.
//
// What it walks (every envelope of @dozor/crypto that the database keeps; found by the purposes of EnvelopeContext):
//   secret_values.value_enc            purpose secret-value     rewritten, in the scope of the company (dozor_app, tenant)
//   checks.heartbeat_token_enc         purpose heartbeat-token  rewritten, in the scope of the company
//   user_credentials.totp_secret_enc   purpose totp-secret      rewritten, in the scope of the account (dozor_app, user); the accounts
//                                                               are the members of the companies walked (memberships, tenant scope)
//   outbox.payload.token, invite_email purpose invite-token     COUNTED ONLY: no role may change a payload (0002-04 grants). A pending
//                                                               row is sent or expires by itself; until then it needs its key. A final
//                                                               row is never read again.
// and counts the MACs that cannot be re-keyed (they verify only while their key stays in the keyring): the unused backup codes and the
// open email codes of the same accounts.
// dozor_system (BYPASSRLS) only lists the companies (orgs: S (id)); every read and write of a value happens in the tenant or user scope,
// so the job needs no new grant. NOT reached: accounts that are members of no company (no role may list them); `./dozor.sh rotate-key
// count` counts every row as the superuser.
//
// One transaction per page of at most `batchSize` rows of one table and company (one per account). A rewrite is a compare-and-set on
// the old bytes (`... AND value_enc = <old>`): a value changed meanwhile wins, the row is counted as a conflict and taken by the next
// run. Each rewrite writes an audit row in the same statement (actor `system`, source `system`, the key ids before and after, no value);
// the company row is taken FOR KEY SHARE first (backend rules: an insert that references orgs). The counts of a page enter the report
// only after its transaction committed: a page that fails counts nothing (its company is counted as failed).
// Audit objects (security review of T-436, B1): a secret value is audited as object `secret` (the object of the API's own secret edits,
// read by nobody but the audit list); a heartbeat token as object `heartbeat_token` with the check id, NOT `check`: entries of object
// `check` are the changes of a check on the timeline of its service (api services/history.ts) and move the orphan time of the janitor
// (jobs/janitor/statements.ts). object_type is free text (CHECK: length only), so the new value needs no migration; the panel shows an
// unknown object type as its code.
// A dry run reads, decrypts and counts; its store refuses every statement that is not one of the reads below (readOnlyStore). The
// database client opens every scope READ WRITE and its SQL guard refuses SET, so a READ ONLY transaction is not available to this job.
// Values, plaintexts and envelopes never reach a log or the report; key ids are not secret (every envelope carries its key id in clear).
import { DecryptError, EncryptError, type EnvelopeContext, envelopeKeyId, reencrypt } from '@dozor/crypto/envelope';
import type { Keyring } from '@dozor/crypto/keyring';
import { type AppDatabase, isUuid, type Row, type ScopeOptions, type SystemDatabase } from '@dozor/database/client';
import { z } from 'zod';
import type { Logger } from '../../logger.ts';

export type Query = (sql: string, values?: readonly unknown[]) => Promise<Row[]>;

/** The three kinds of scope the job uses, each one transaction. A narrow port: the unit tests give an in-memory one. */
export interface RekeyStore {
  /** dozor_system: lists the companies only. */
  system<T>(fn: (query: Query) => Promise<T>): Promise<T>;
  /** dozor_app with app.org_id. */
  tenant<T>(orgId: string, fn: (query: Query) => Promise<T>): Promise<T>;
  /** dozor_app with app.user_id. */
  user<T>(userId: string, fn: (query: Query) => Promise<T>): Promise<T>;
}

export function rekeyStore(app: AppDatabase<unknown>, system: SystemDatabase<unknown>, options: ScopeOptions = {}): RekeyStore {
  return {
    system: (fn) => system.system((scope) => fn(scope.query), options),
    tenant: (orgId, fn) => app.tenant(orgId, options, (scope) => fn(scope.query)),
    user: (userId, fn) => app.user(userId, (scope) => fn(scope.query), options),
  };
}

/**
 * envelope  rewritten by the job;
 * drains    not rewritten (no grant): the row is sent or expires by itself and needs its key until then;
 * kept      never read again: does not block the removal of a key;
 * mac       cannot be re-keyed: verifies only while its key stays in ENCRYPTION_KEY.
 */
export type ColumnKind = 'envelope' | 'drains' | 'kept' | 'mac';

export const COLUMNS = [
  { column: 'secret_values.value_enc', kind: 'envelope' },
  { column: 'checks.heartbeat_token_enc', kind: 'envelope' },
  { column: 'user_credentials.totp_secret_enc', kind: 'envelope' },
  { column: 'outbox.invite_email.token pending', kind: 'drains' },
  { column: 'outbox.invite_email.token final', kind: 'kept' },
  { column: 'backup_codes.code_hash unused', kind: 'mac' },
  { column: 'email_codes.code_mac open', kind: 'mac' },
] as const satisfies readonly { column: string; kind: ColumnKind }[];

export type ColumnName = (typeof COLUMNS)[number]['column'];

/** The key id of a value that has none (not an envelope, not a v1 MAC). The CHECKs of the columns make it impossible; counted anyway. */
export const NO_KEY = '?';

export interface ColumnReport {
  readonly column: ColumnName;
  readonly kind: ColumnKind;
  /** Rows found per key id of their header. */
  readonly keys: Readonly<Record<string, number>>;
  /** Rows found under a key other than the active one. */
  readonly stale: number;
  /** Rows written under the active key by this run and committed (always 0 in a dry run). */
  readonly rewritten: number;
  /** Rows whose value changed between the read and the compare-and-set: left for the next run. */
  readonly conflicts: number;
  /** Stale rows that do not decrypt with this keyring (its key is missing, or the row is damaged): left, they need a person. */
  readonly unreadable: number;
}

/** Where an unreadable value is: ids only. */
export interface RowRef {
  readonly column: ColumnName;
  readonly orgId: string | null;
  readonly id: string;
}

export interface RekeyReport {
  readonly dryRun: boolean;
  readonly activeKeyId: string;
  readonly keyIds: readonly string[];
  /** Companies walked to the end, and companies a page of which failed (logged; their other pages may have been done). */
  readonly companies: number;
  readonly failedCompanies: number;
  /** Companies of `orgIds` that do not exist (or are not visible): nothing of them was walked. */
  readonly missingCompanies: readonly string[];
  readonly accounts: number;
  readonly failedAccounts: number;
  /** The run was stopped (signal) before it was through. */
  readonly stopped: boolean;
  readonly columns: readonly ColumnReport[];
  /** The first MAX_SAMPLES unreadable rows. */
  readonly unreadableRows: readonly RowRef[];
}

export const MAX_SAMPLES = 20;
export const DEFAULT_BATCH_SIZE = 100;
export const MAX_BATCH_SIZE = 1_000;

export const AUDIT_ACTION = 'system.rekey';
export const AUDIT_SOURCE = 'system';
/** The audit object of a re-encrypted heartbeat token (see the head of this file): never `check`. */
export const HEARTBEAT_AUDIT_OBJECT = 'heartbeat_token';

export interface RekeyOptions {
  readonly store: RekeyStore;
  readonly keyring: Keyring;
  readonly logger: Logger;
  readonly dryRun: boolean;
  /** Rows per page and transaction, 1..MAX_BATCH_SIZE. Also the companies per page of the list. Default DEFAULT_BATCH_SIZE. */
  readonly batchSize?: number;
  /** Only these companies (and their members); absent: every company. */
  readonly orgIds?: readonly string[];
  /** Checked before every page; the store's scopes should carry the same signal. */
  readonly signal?: AbortSignal;
}

// ---- statements ---------------------------------------------------------------------------------------------------------------
// $2 is the cursor (the last key of the previous page, NULL for the first page), $3 the page size.

/** dozor_system. $1 cursor, $2 limit. */
export const COMPANIES_SQL = 'SELECT id FROM orgs WHERE ($1::uuid IS NULL OR id > $1::uuid) ORDER BY id LIMIT $2';

/** Tenant scope: whether the company of a given --org exists (the tenant policy shows the row of the current company only). */
export const COMPANY_SQL = 'SELECT id FROM orgs WHERE id = $1';

export const LOCK_COMPANY_SQL = 'SELECT id FROM orgs WHERE id = $1 FOR KEY SHARE';

export const SECRET_VALUES_SQL = `SELECT id, secret_id, env_id, value_enc FROM secret_values
  WHERE org_id = $1 AND ($2::uuid IS NULL OR id > $2::uuid) ORDER BY id LIMIT $3`;

/** $1 company, $2 row, $3 new envelope, $4 old envelope, $5 action, $6 diff, $7 source. One row back: written; none: the value changed. */
export const SECRET_VALUE_WRITE_SQL = `WITH changed AS (
    UPDATE secret_values SET value_enc = $3 WHERE org_id = $1 AND id = $2 AND value_enc = $4 RETURNING secret_id, env_id
  )
  INSERT INTO audit_log (org_id, id, actor_type, actor_id, action, object_type, object_id, env_id, diff, source)
  SELECT $1, gen_random_uuid(), 'system', NULL, $5, 'secret', c.secret_id::text, c.env_id, $6::jsonb, $7 FROM changed c
  RETURNING object_id`;

export const HEARTBEAT_TOKENS_SQL = `SELECT id, heartbeat_token_enc FROM checks
  WHERE org_id = $1 AND heartbeat_token_enc IS NOT NULL AND ($2::uuid IS NULL OR id > $2::uuid) ORDER BY id LIMIT $3`;

/** Parameters as SECRET_VALUE_WRITE_SQL. The audit object is HEARTBEAT_AUDIT_OBJECT, never `check` (B1 of the review). */
export const HEARTBEAT_TOKEN_WRITE_SQL = `WITH changed AS (
    UPDATE checks SET heartbeat_token_enc = $3 WHERE org_id = $1 AND id = $2 AND heartbeat_token_enc = $4 RETURNING id
  )
  INSERT INTO audit_log (org_id, id, actor_type, actor_id, action, object_type, object_id, env_id, diff, source)
  SELECT $1, gen_random_uuid(), 'system', NULL, $5, '${HEARTBEAT_AUDIT_OBJECT}', c.id::text, NULL, $6::jsonb, $7 FROM changed c
  RETURNING object_id`;

export const INVITE_ROWS_SQL = `SELECT id::text AS id, status, payload->>'token' AS token FROM outbox
  WHERE org_id = $1 AND kind = 'invite_email' AND ($2::bigint IS NULL OR id > $2::bigint) ORDER BY id LIMIT $3`;

export const MEMBERS_SQL = `SELECT user_id FROM memberships
  WHERE org_id = $1 AND ($2::uuid IS NULL OR user_id > $2::uuid) ORDER BY user_id LIMIT $3`;

/** User scope. $1 the account. */
export const TOTP_SQL = 'SELECT totp_secret_enc FROM user_credentials WHERE user_id = $1 AND totp_secret_enc IS NOT NULL';

/** $1 account, $2 new envelope, $3 old envelope, $4 action, $5 diff, $6 source. */
export const TOTP_WRITE_SQL = `WITH changed AS (
    UPDATE user_credentials SET totp_secret_enc = $2 WHERE user_id = $1 AND totp_secret_enc = $3 RETURNING user_id
  )
  INSERT INTO account_audit_log (id, user_id, action, object_type, object_id, diff, source)
  SELECT gen_random_uuid(), c.user_id, $4, 'totp', NULL, $5::jsonb, $6 FROM changed c
  RETURNING id`;

/** The key id of a v1 MAC is its second dot-separated part (`v1.<key id>.<mac>`); argon2id codes name no key and are not counted. */
export const BACKUP_CODES_SQL = `SELECT split_part(code_hash, '.', 2) AS key_id, count(*)::int AS n FROM backup_codes
  WHERE user_id = $1 AND used_at IS NULL AND code_hash LIKE 'v1.%' GROUP BY 1`;

export const EMAIL_CODES_SQL = `SELECT split_part(code_mac, '.', 2) AS key_id, count(*)::int AS n FROM email_codes
  WHERE user_id = $1 AND consumed_at IS NULL AND expires_at > now() GROUP BY 1`;

/** Every statement a dry run may send: plain reads, no lock, no write. */
export const READ_STATEMENTS: ReadonlySet<string> = new Set([
  COMPANIES_SQL,
  COMPANY_SQL,
  SECRET_VALUES_SQL,
  HEARTBEAT_TOKENS_SQL,
  INVITE_ROWS_SQL,
  MEMBERS_SQL,
  TOTP_SQL,
  BACKUP_CODES_SQL,
  EMAIL_CODES_SQL,
]);

export class DryRunWriteError extends Error {
  override readonly name = 'DryRunWriteError';

  constructor() {
    super('rekey: a dry run sends only the reads of READ_STATEMENTS');
  }
}

/** The store of a dry run: a statement that is not a read of READ_STATEMENTS is refused before it reaches the database. */
export function readOnlyStore(store: RekeyStore): RekeyStore {
  const guard =
    (query: Query): Query =>
    (sql, values) =>
      READ_STATEMENTS.has(sql) ? query(sql, values) : Promise.reject(new DryRunWriteError());
  return {
    system: (fn) => store.system((query) => fn(guard(query))),
    tenant: (orgId, fn) => store.tenant(orgId, (query) => fn(guard(query))),
    user: (userId, fn) => store.user(userId, (query) => fn(guard(query))),
  };
}

// ---- rows -----------------------------------------------------------------------------------------------------------------------

const bytes = z.custom<Buffer>((value) => Buffer.isBuffer(value), 'bytea');
/** Any id the uuid type of Postgres prints (z.uuid() would refuse ids that are not of an RFC variant). */
const uuid = z.string().refine(isUuid, 'uuid');
const CompanyRow = z.object({ id: uuid });
const SecretValueRow = z.object({ id: uuid, secret_id: uuid, env_id: uuid.nullable(), value_enc: bytes });
const HeartbeatRow = z.object({ id: uuid, heartbeat_token_enc: bytes });
const InviteRow = z.object({ id: z.string().regex(/^[0-9]{1,19}$/), status: z.string(), token: z.string().nullable() });
const MemberRow = z.object({ user_id: uuid });
const TotpRow = z.object({ totp_secret_enc: bytes });
const MacCountRow = z.object({ key_id: z.string(), n: z.number().int().nonnegative() });

const KEY_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;

interface Tally {
  keys: Map<string, number>;
  stale: number;
  rewritten: number;
  conflicts: number;
  unreadable: number;
}

const emptyTally = (): Tally => ({ keys: new Map(), stale: 0, rewritten: 0, conflicts: 0, unreadable: 0 });

/** The counts of one transaction; they enter the report only after it committed (#merge). */
class Batch {
  readonly tallies = new Map<ColumnName, Tally>();
  readonly samples: RowRef[] = [];
  readonly users: string[] = [];

  tally(column: ColumnName): Tally {
    let tally = this.tallies.get(column);
    if (tally === undefined) {
      tally = emptyTally();
      this.tallies.set(column, tally);
    }
    return tally;
  }
}

function positiveBatch(value: number | undefined): number {
  const batch = value ?? DEFAULT_BATCH_SIZE;
  if (!Number.isSafeInteger(batch) || batch < 1 || batch > MAX_BATCH_SIZE) {
    throw new RangeError(`rekey: batchSize must be an integer 1..${String(MAX_BATCH_SIZE)}`);
  }
  return batch;
}

function companyList(orgIds: readonly string[] | undefined): string[] | null {
  if (orgIds === undefined) return null;
  if (orgIds.length === 0) throw new RangeError('rekey: orgIds is empty (leave it out for every company)');
  if (!orgIds.every(isUuid)) throw new RangeError('rekey: orgIds must be UUIDs');
  return [...new Set(orgIds.map((id) => id.toLowerCase()))].sort();
}

/** A page of one table: the key of its last row (the cursor of the next page) and its number of rows. */
interface Page {
  readonly last: string | null;
  readonly count: number;
}

/** What a stale value becomes: written, nothing to do (dry run), or unreadable. */
type Step = { readonly kind: 'write'; readonly envelope: Buffer; readonly from: string } | { readonly kind: 'skip' } | { readonly kind: 'unreadable' };

export class Rekey {
  readonly #o: RekeyOptions;
  readonly #store: RekeyStore;
  readonly #batch: number;
  readonly #orgIds: string[] | null;
  readonly #active: string;
  readonly #tallies = new Map<ColumnName, Tally>();
  readonly #samples: RowRef[] = [];
  #ran = false;

  constructor(options: RekeyOptions) {
    this.#o = options;
    this.#store = options.dryRun ? readOnlyStore(options.store) : options.store;
    this.#batch = positiveBatch(options.batchSize);
    this.#orgIds = companyList(options.orgIds);
    this.#active = options.keyring.activeKeyId;
    for (const { column } of COLUMNS) this.#tallies.set(column, emptyTally());
  }

  /** One run over every company and then over their members. Once per instance: the counts belong to one run. */
  async run(): Promise<RekeyReport> {
    if (this.#ran) throw new Error('rekey: an instance runs once');
    this.#ran = true;
    const users = new Set<string>();
    const missingCompanies: string[] = [];
    let companies = 0;
    let failedCompanies = 0;
    let accounts = 0;
    let failedAccounts = 0;
    let stopped = false;

    companies: for await (const page of this.#companies()) {
      for (const orgId of page) {
        if (this.#stopped()) {
          stopped = true;
          break companies;
        }
        try {
          if (this.#orgIds !== null && !(await this.#exists(orgId))) {
            missingCompanies.push(orgId);
            continue;
          }
          await this.#company(orgId, users);
          companies += 1;
        } catch (error) {
          if (this.#stopped()) {
            stopped = true;
            break companies;
          }
          failedCompanies += 1;
          this.#o.logger.error('rekey.company_failed', error, { orgId });
        }
      }
    }
    if (this.#stopped()) stopped = true;

    if (!stopped) {
      for (const userId of [...users].sort()) {
        if (this.#stopped()) {
          stopped = true;
          break;
        }
        try {
          await this.#account(userId);
          accounts += 1;
        } catch (error) {
          if (this.#stopped()) {
            stopped = true;
            break;
          }
          failedAccounts += 1;
          // The account id stays out of the log; the count is in the report.
          this.#o.logger.error('rekey.account_failed', error);
        }
      }
    }

    return {
      dryRun: this.#o.dryRun,
      activeKeyId: this.#active,
      keyIds: this.#o.keyring.keyIds,
      companies,
      failedCompanies,
      missingCompanies,
      accounts,
      failedAccounts,
      stopped,
      columns: COLUMNS.map(({ column, kind }) => {
        const tally = this.#tallies.get(column) ?? emptyTally();
        return {
          column,
          kind,
          keys: Object.fromEntries([...tally.keys].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
          stale: tally.stale,
          rewritten: tally.rewritten,
          conflicts: tally.conflicts,
          unreadable: tally.unreadable,
        };
      }),
      unreadableRows: [...this.#samples],
    };
  }

  #stopped(): boolean {
    return this.#o.signal?.aborted === true;
  }

  /** The counts of a committed transaction into the report. */
  #merge(batch: Batch, users?: Set<string>): void {
    for (const [column, part] of batch.tallies) {
      const tally = this.#tallies.get(column);
      if (tally === undefined) throw new Error(`rekey: unknown column ${column}`);
      for (const [keyId, n] of part.keys) tally.keys.set(keyId, (tally.keys.get(keyId) ?? 0) + n);
      tally.stale += part.stale;
      tally.rewritten += part.rewritten;
      tally.conflicts += part.conflicts;
      tally.unreadable += part.unreadable;
    }
    for (const ref of batch.samples) if (this.#samples.length < MAX_SAMPLES) this.#samples.push(ref);
    for (const user of batch.users) users?.add(user);
  }

  async *#companies(): AsyncGenerator<string[]> {
    if (this.#orgIds !== null) {
      yield this.#orgIds;
      return;
    }
    let cursor: string | null = null;
    for (;;) {
      if (this.#stopped()) return;
      const after: string | null = cursor;
      const rows: Row[] = await this.#store.system((query) => query(COMPANIES_SQL, [after, this.#batch]));
      const ids: string[] = rows.map((row) => CompanyRow.parse(row).id);
      if (ids.length > 0) yield ids;
      const last: string | undefined = ids.at(-1);
      if (ids.length < this.#batch || last === undefined) return;
      cursor = last;
    }
  }

  async #exists(orgId: string): Promise<boolean> {
    const rows = await this.#store.tenant(orgId, (query) => query(COMPANY_SQL, [orgId]));
    return rows.length === 1;
  }

  /** Counts `n` values under a key id; values under another key than the active one are stale. True: they are stale. */
  #count(batch: Batch, column: ColumnName, keyId: string, n = 1): boolean {
    const tally = batch.tally(column);
    tally.keys.set(keyId, (tally.keys.get(keyId) ?? 0) + n);
    if (keyId === this.#active) return false;
    tally.stale += n;
    return true;
  }

  /** A stale envelope: decrypted and encrypted again under the active key; in a dry run only decrypted. */
  #step(batch: Batch, column: ColumnName, ref: RowRef, context: EnvelopeContext, envelope: Buffer): Step {
    const keyId = envelopeKeyId(envelope) ?? NO_KEY;
    if (!this.#count(batch, column, keyId)) return { kind: 'skip' };
    let result;
    try {
      result = reencrypt(this.#o.keyring, context, envelope);
    } catch (error) {
      // Both errors carry no value. EncryptError would mean a context the database cannot hold; the row is left all the same.
      if (!(error instanceof DecryptError) && !(error instanceof EncryptError)) throw error;
      batch.tally(column).unreadable += 1;
      batch.samples.push(ref);
      return { kind: 'unreadable' };
    }
    if (result.status === 'unchanged' || this.#o.dryRun) return { kind: 'skip' };
    return { kind: 'write', envelope: result.envelope, from: keyId };
  }

  #diff(from: string): string {
    return JSON.stringify({ before: { key_id: from }, after: { key_id: this.#active } });
  }

  #written(batch: Batch, column: ColumnName, rows: readonly Row[]): void {
    const tally = batch.tally(column);
    if (rows.length === 1) tally.rewritten += 1;
    else tally.conflicts += 1;
  }

  /** Pages of one table of one company, each one transaction; `page` returns the last key of the page and how many rows it had. */
  async #pages(orgId: string, users: Set<string>, page: (query: Query, cursor: string | null, batch: Batch) => Promise<Page>): Promise<void> {
    let cursor: string | null = null;
    for (;;) {
      if (this.#stopped()) throw new Error('rekey: stopped');
      const after: string | null = cursor;
      const batch = new Batch();
      const { last, count }: Page = await this.#store.tenant(orgId, (query) => page(query, after, batch));
      // Only now has the transaction committed.
      this.#merge(batch, users);
      if (count < this.#batch || last === null) return;
      cursor = last;
    }
  }

  async #company(orgId: string, users: Set<string>): Promise<void> {
    // The company row FOR KEY SHARE before the first write of a transaction; false: the company is gone, nothing is written.
    const lockOnce = (query: Query): (() => Promise<boolean>) => {
      let locked: boolean | null = null;
      return async () => {
        locked ??= (await query(LOCK_COMPANY_SQL, [orgId])).length === 1;
        return locked;
      };
    };

    await this.#pages(orgId, users, async (query, cursor, batch) => {
      const rows = (await query(SECRET_VALUES_SQL, [orgId, cursor, this.#batch])).map((row) => SecretValueRow.parse(row));
      const lock = lockOnce(query);
      for (const row of rows) {
        const column = 'secret_values.value_enc';
        const context = { purpose: 'secret-value', orgId, secretId: row.secret_id, environmentId: row.env_id } as const;
        const step = this.#step(batch, column, { column, orgId, id: row.id }, context, row.value_enc);
        if (step.kind !== 'write' || !(await lock())) continue;
        const values = [orgId, row.id, step.envelope, row.value_enc, AUDIT_ACTION, this.#diff(step.from), AUDIT_SOURCE];
        this.#written(batch, column, await query(SECRET_VALUE_WRITE_SQL, values));
      }
      return { last: rows.at(-1)?.id ?? null, count: rows.length };
    });

    await this.#pages(orgId, users, async (query, cursor, batch) => {
      const rows = (await query(HEARTBEAT_TOKENS_SQL, [orgId, cursor, this.#batch])).map((row) => HeartbeatRow.parse(row));
      const lock = lockOnce(query);
      for (const row of rows) {
        const column = 'checks.heartbeat_token_enc';
        const context = { purpose: 'heartbeat-token', orgId, checkId: row.id } as const;
        const step = this.#step(batch, column, { column, orgId, id: row.id }, context, row.heartbeat_token_enc);
        if (step.kind !== 'write' || !(await lock())) continue;
        const values = [orgId, row.id, step.envelope, row.heartbeat_token_enc, AUDIT_ACTION, this.#diff(step.from), AUDIT_SOURCE];
        this.#written(batch, column, await query(HEARTBEAT_TOKEN_WRITE_SQL, values));
      }
      return { last: rows.at(-1)?.id ?? null, count: rows.length };
    });

    await this.#pages(orgId, users, async (query, cursor, batch) => {
      const rows = (await query(INVITE_ROWS_SQL, [orgId, cursor, this.#batch])).map((row) => InviteRow.parse(row));
      for (const row of rows) {
        const keyId = row.token === null ? null : envelopeKeyId(Buffer.from(row.token, 'base64'));
        this.#count(batch, row.status === 'pending' ? 'outbox.invite_email.token pending' : 'outbox.invite_email.token final', keyId ?? NO_KEY);
      }
      return { last: rows.at(-1)?.id ?? null, count: rows.length };
    });

    await this.#pages(orgId, users, async (query, cursor, batch) => {
      const rows = (await query(MEMBERS_SQL, [orgId, cursor, this.#batch])).map((row) => MemberRow.parse(row));
      for (const row of rows) batch.users.push(row.user_id);
      return { last: rows.at(-1)?.user_id ?? null, count: rows.length };
    });
  }

  async #account(userId: string): Promise<void> {
    const batch = new Batch();
    await this.#store.user(userId, async (query) => {
      const column = 'user_credentials.totp_secret_enc';
      const [found] = await query(TOTP_SQL, [userId]);
      if (found !== undefined) {
        const envelope = TotpRow.parse(found).totp_secret_enc;
        const step = this.#step(batch, column, { column, orgId: null, id: userId }, { purpose: 'totp-secret', userId }, envelope);
        if (step.kind === 'write') {
          this.#written(batch, column, await query(TOTP_WRITE_SQL, [userId, step.envelope, envelope, AUDIT_ACTION, this.#diff(step.from), AUDIT_SOURCE]));
        }
      }
      for (const [sql, mac] of [
        [BACKUP_CODES_SQL, 'backup_codes.code_hash unused'],
        [EMAIL_CODES_SQL, 'email_codes.code_mac open'],
      ] as const) {
        for (const row of await query(sql, [userId])) {
          const { key_id: keyId, n } = MacCountRow.parse(row);
          this.#count(batch, mac, KEY_ID.test(keyId) ? keyId : NO_KEY, n);
        }
      }
    });
    this.#merge(batch);
  }
}
