// The only way to the data: a scope, which is one transaction of its own with the settings of one context. See README, "Design".
import pg from 'pg';
import { inspect } from 'node:util';
import { Sequelize, Transaction } from 'sequelize';
import { DbError, outgoingError, toDbError } from './errors.ts';
import { Lease, type Row } from './lease.ts';
import { checkDatabaseOptions, DatabaseConfigError, type DatabaseOptions, debugLoggingEnabled } from './params.ts';
import { OAUTH_PROVIDERS } from './providers.ts';
import { commitSql, type Context, contextChanged, enterSql } from './scope-sql.ts';
import { isUuid } from './uuid.ts';

export { CONTEXT_SETTINGS, type ContextSetting } from './scope-sql.ts';

export type LookupKind = 'email' | 'hash' | 'identity' | 'public';
export interface LookupValue {
  readonly email: string;
  /** 32 bytes of SHA-256. */
  readonly hash: Uint8Array;
  readonly identity: { readonly provider: (typeof OAUTH_PROVIDERS)[number]; readonly subject: string };
  /** Slug or domain of a public page (T-023). */
  readonly public: string;
}

export interface ScopeOptions {
  /** At most `scopeTimeoutMs` of the database, which is also the default. */
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}
export interface TenantOptions extends ScopeOptions {
  /** The acting person, only when the scope has to write rows of the account (accept an invite, create a company). */
  readonly userId?: string;
}

export interface Scope<M> {
  /** For the models: `models.Service.findAll({ transaction })`. A model call without it is refused. */
  readonly transaction: Transaction;
  readonly models: M;
  /** One raw statement with `$1` parameters, checked by sql-guard.ts. */
  readonly query: (sql: string, values?: readonly unknown[]) => Promise<Row[]>;
  /** A part that may fail (a unique violation) without losing the whole transaction. Not in parallel with other statements. */
  readonly savepoint: <T>(fn: () => Promise<T>) => Promise<T>;
}
export interface TenantScope<M> extends Scope<M> {
  readonly orgId: string;
}
export interface UserScope<M> extends Scope<M> {
  readonly userId: string;
}

export interface AppDatabase<M> {
  readonly models: M;
  readonly tenant: {
    <T>(orgId: string, fn: (scope: TenantScope<M>) => Promise<T>): Promise<T>;
    <T>(orgId: string, options: TenantOptions, fn: (scope: TenantScope<M>) => Promise<T>): Promise<T>;
  };
  readonly user: <T>(userId: string, fn: (scope: UserScope<M>) => Promise<T>, options?: ScopeOptions) => Promise<T>;
  /** Before the account or the company is known. Sees only rows that match `value` exactly. */
  readonly lookup: <K extends LookupKind, T>(
    kind: K,
    value: LookupValue[K],
    fn: (scope: Scope<M>) => Promise<T>,
    options?: ScopeOptions,
  ) => Promise<T>;
  readonly close: () => Promise<void>;
}
/** Role dozor_system (BYPASSRLS): all companies, only granted columns. Scheduler and outbox relay only; every use is reviewed. */
export interface SystemDatabase<M> {
  readonly models: M;
  readonly system: <T>(fn: (scope: Scope<M>) => Promise<T>, options?: ScopeOptions) => Promise<T>;
  readonly close: () => Promise<void>;
}

export interface OperatorScope<M> extends Scope<M> {
  readonly operatorId: string;
}
/**
 * Role dozor_operator (Q-98, T-197): the admin API only. No right on any table of a company: it reads them only through the aggregate
 * functions of dozor_stats (models/operator stats.ts), and writes only the operator tables. No company, no account, no other lookup.
 */
export interface OperatorDatabase<M> {
  readonly models: M;
  /** The scope of one operator (`app.operator_id`): the operator tables, the aggregates. The audit log takes rows of this operator only. */
  readonly operator: <T>(operatorId: string, fn: (scope: OperatorScope<M>) => Promise<T>, options?: ScopeOptions) => Promise<T>;
  /** Before the operator is known: at most the operator whose credential has exactly this SHA-256 (32 bytes). A hit is no authentication. */
  readonly lookup: <T>(credentialHash: Uint8Array, fn: (scope: Scope<M>) => Promise<T>, options?: ScopeOptions) => Promise<T>;
  readonly close: () => Promise<void>;
}

interface RoleRule {
  readonly name: string;
  readonly bypassRls: boolean;
}

// PG* variables fill only what is empty, so everything pg can read from them is given. `replication` has no harmless empty value,
// 'false' is what the server takes for "no".
class IsolatedClient extends pg.Client {
  constructor(config: pg.ClientConfig) {
    const fixed = { ...config, replication: 'false', sslnegotiation: 'postgres' as const, fallback_application_name: 'dozor', binary: false };
    super(fixed);
  }
}

function noCls(): void {
  if (Reflect.get(Sequelize, '_cls') !== undefined) throw new DatabaseConfigError('cls_enabled');
}

function createSequelize(options: DatabaseOptions): Sequelize {
  checkDatabaseOptions(options);
  noCls();
  if (debugLoggingEnabled(process.env.DEBUG)) throw new DatabaseConfigError('debug_logging');
  const settings = {
    dialect: 'postgres' as const,
    dialectModule: { Client: IsolatedClient, types: pg.types },
    host: options.host,
    port: options.port,
    username: options.user,
    password: options.password,
    database: options.database,
    logging: false as const,
    // Otherwise Sequelize opens one more connection of its own to ask for the version.
    databaseVersion: '16.0.0',
    // Set at the start of the session (options below), so that DISCARD ALL goes back to them.
    keepDefaultTimezone: true,
    define: { timestamps: false, freezeTableName: true, schema: 'public' },
    pool: { max: options.poolMax, min: 0, acquire: options.acquireTimeoutMs, idle: 10_000, evict: 1_000 },
    retry: { max: 1 },
    dialectOptions: {
      application_name: options.applicationName,
      client_encoding: 'UTF8',
      ssl: options.tls === false ? false : { rejectUnauthorized: true, ...(options.tls.ca === undefined ? {} : { ca: options.tls.ca }) },
      connectionTimeoutMillis: options.connectTimeoutMs,
      statement_timeout: options.scopeTimeoutMs,
      lock_timeout: options.scopeTimeoutMs,
      idle_in_transaction_session_timeout: options.scopeTimeoutMs,
      query_timeout: options.scopeTimeoutMs + 5_000,
      keepAlive: true,
      clientMinMessages: 'ignore',
      options: '-c search_path=public,pg_temp -c TimeZone=UTC -c client_min_messages=warning',
    },
  };
  return new Sequelize(settings);
}

/** Hashes, MACs, envelopes, and stored answers of an Idempotency-Key, which may hold anything the API answered. */
const SECRET_FIELD = /(?:_hash|_enc|_mac|Hash|Enc|Mac)$|^response_?[bB]ody$/;

/**
 * toJSON, JSON.stringify and printing an instance leave out hashes, MACs and envelopes: an answer, an audit diff or a log made from a
 * row cannot carry them. Reading one by name (`row.tokenHash`, `get('tokenHash')`) and `raw: true` still give it.
 */
function hideSecretColumns(model: Sequelize['models'][string]): void {
  const hidden = new Set(Object.entries(model.getAttributes()).flatMap(([name, a]) => (SECRET_FIELD.test(a.field ?? name) ? [name] : [])));
  const plain = (instance: unknown): object => {
    const get: unknown = Reflect.get(instance as object, 'get');
    if (typeof get !== 'function') return {};
    const values: unknown = Reflect.apply(get, instance, [{ plain: true }]);
    const visible = Object.entries(values as object).filter(([name]) => !hidden.has(name) && !SECRET_FIELD.test(name));
    return structuredClone(Object.fromEntries(visible));
  };
  Object.defineProperties(model.prototype, {
    toJSON: {
      value: function (this: unknown) {
        return plain(this);
      },
    },
    [inspect.custom]: {
      value: function (this: unknown) {
        return { [model.name]: plain(this) };
      },
    },
  });
}

class Engine<M> {
  readonly models: M;
  readonly #sequelize: Sequelize;
  readonly #options: DatabaseOptions;
  readonly #role: RoleRule;
  /** Acquire requests and transactions made by this engine. Everything else is refused. */
  readonly #requests = new WeakSet<object>();
  readonly #transactions = new WeakSet<object>();

  constructor(options: DatabaseOptions, role: RoleRule, defineModels: (sequelize: Sequelize) => M) {
    this.#options = options;
    this.#role = role;
    this.#sequelize = createSequelize(options);
    this.models = defineModels(this.#sequelize);
    this.#closeSideDoors();
  }

  /** No connection, no transaction and no schema change outside a scope, whatever the models are asked for. */
  #closeSideDoors(): void {
    const sequelize = this.#sequelize;
    sequelize.addHook('beforePoolAcquire', (request: object) => {
      if (!this.#requests.has(request)) throw new DbError('outside_scope');
    });
    sequelize.addHook('beforeQuery', (options: object) => {
      if (!this.#isOurs(Reflect.get(options, 'transaction'))) throw new DbError('outside_scope');
    });
    // The validation errors of Sequelize hold the instance and the value.
    const refuseValues = (): never => {
      throw new DbError('validation');
    };
    // The types of Sequelize do not know this hook.
    const addHook = sequelize.addHook.bind(sequelize);
    Reflect.apply(addHook, undefined, ['validationFailed', refuseValues]);
    const refuse = (): Promise<never> => Promise.reject(new DbError('outside_scope'));
    const nested = sequelize.transaction.bind(sequelize);
    Object.defineProperties(sequelize, {
      // Nested ones (savepoints) are made by some model calls; a top-level one would have no context.
      transaction: {
        value: (options: unknown, callback: unknown): unknown => {
          const parent: unknown = typeof options === 'object' && options !== null ? Reflect.get(options, 'transaction') : undefined;
          return this.#isOurs(parent) ? Reflect.apply(nested, sequelize, callback === undefined ? [options] : [options, callback]) : refuse();
        },
      },
      sync: { value: refuse },
      drop: { value: refuse },
      truncate: { value: refuse },
      authenticate: { value: refuse },
    });
    for (const model of Object.values(sequelize.models)) {
      Object.defineProperties(model, { sync: { value: refuse }, drop: { value: refuse } });
      hideSecretColumns(model);
    }
  }

  #isOurs(transaction: unknown): boolean {
    let current = transaction;
    while (typeof current === 'object' && current !== null) {
      if (this.#transactions.has(current)) return true;
      current = Reflect.get(current, 'parent');
    }
    return false;
  }

  /** Connections on their way back to the pool (DISCARD ALL, then release or destroy), which no caller waits for. */
  readonly #returning = new Set<Promise<void>>();

  async close(): Promise<void> {
    await Promise.all([...this.#returning]);
    await this.#sequelize.connectionManager.close();
  }

  async #acquire(): Promise<pg.Client> {
    const request = { type: 'write' as const };
    this.#requests.add(request);
    const connection: unknown = await this.#sequelize.connectionManager.getConnection(request);
    if (!(connection instanceof pg.Client)) throw new DbError('unknown');
    return connection;
  }

  /**
   * A cancel request of the protocol, on a connection of its own, for the statement that runs on `client`. Closing the socket alone does not
   * stop the server: it notices only when it next writes, and a statement may run until statement_timeout. The request names the backend
   * and its secret key, so it can never reach another session; the connection is closed afterwards anyway. Waits at most 2 s, never throws.
   * The request goes out unencrypted also when the scopes use TLS (pg sends it on 'connect', before any TLS handshake, as libpq before
   * Postgres 17 does): it carries the process id and the cancel key of that one backend, no data and no password.
   */
  async #cancel(client: pg.Client): Promise<void> {
    const processId: unknown = Reflect.get(client, 'processID');
    const secretKey: unknown = Reflect.get(client, 'secretKey');
    if (typeof processId !== 'number' || typeof secretKey !== 'number') return;
    const connection = new pg.Connection();
    await new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        connection.stream.destroy();
        resolve();
      };
      const timer = setTimeout(done, 2_000);
      connection.on('error', done);
      connection.on('end', done);
      connection.on('connect', () => {
        Reflect.apply(Reflect.get(connection, 'cancel') as (pid: number, key: number) => void, connection, [processId, secretKey]);
      });
      Reflect.apply(Reflect.get(connection, 'connect') as (port: number, host: string) => void, connection, [this.#options.port, this.#options.host]);
    });
  }

  async #destroy(client: pg.Client): Promise<void> {
    try {
      await this.#sequelize.connectionManager.destroyConnection(client);
    } catch {
      // Already gone. The error that led here is the one to report.
    }
  }

  /** Only a connection that is known to be idle goes back to the pool. */
  async #release(client: pg.Client): Promise<void> {
    try {
      this.#sequelize.connectionManager.releaseConnection(client);
    } catch {
      await this.#destroy(client);
    }
  }

  async run<T>(context: Context, fn: (scope: Scope<M>) => Promise<T>, options: ScopeOptions): Promise<T> {
    noCls();
    const timeoutMs = options.timeoutMs ?? this.#options.scopeTimeoutMs;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > this.#options.scopeTimeoutMs) throw new DatabaseConfigError('invalid_timeout');
    try {
      return await this.#run(context, fn, timeoutMs, options.signal);
    } catch (error) {
      throw outgoingError(error);
    }
  }

  async #run<T>(context: Context, fn: (scope: Scope<M>) => Promise<T>, timeoutMs: number, signal: AbortSignal | undefined): Promise<T> {
    const aborted = (): boolean => signal?.aborted === true;
    if (aborted()) throw new DbError('cancelled');
    // Built before a connection is taken: a value that cannot be written into them never reaches one.
    const enter = enterSql(context, timeoutMs);
    const commit = commitSql(context, this.#role.name);
    const client = await this.#acquire();
    if (aborted()) {
      await this.#release(client);
      throw new DbError('cancelled');
    }
    const lease = new Lease(client);
    const transaction = new Transaction(this.#sequelize, {});
    const finish = (how: 'commit' | 'rollback'): void => {
      lease.close();
      Object.assign(transaction, { finished: how });
    };
    const notHere = (): never => {
      throw new DbError('forbidden_statement');
    };
    Object.assign(transaction, { connection: lease.handle, commit: notHere, rollback: notHere, afterCommit: notHere });
    this.#transactions.add(transaction);

    let stop: (error: DbError) => void = () => undefined;
    const stopped = new Promise<never>((_, reject) => {
      stop = reject;
    });
    const timer = setTimeout(() => {
      stop(new DbError('timeout'));
    }, timeoutMs);
    const onAbort = (): void => {
      stop(new DbError('cancelled'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const disarm = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };

    const body = async (): Promise<T> => {
      await this.#enter(lease, enter);
      const result = await fn(this.#scope(lease, transaction));
      // Closed at once: a statement the callback starts from now on (a timer, a promise it did not await) is refused, it can never run
      // between the check of the context and COMMIT. One that was started and not awaited before is a mistake as well.
      lease.close();
      if (lease.pending > 0) throw new DbError('scope_closed');
      return result;
    };

    let interrupted = false;
    try {
      const work = body();
      // The loser of the race is handled: its error is not the one reported.
      work.catch(() => undefined);
      stopped.catch(() => undefined);
      const result = await Promise.race([
        work,
        stopped.catch((error: unknown) => {
          interrupted = true;
          throw error;
        }),
      ]);
      // From here the outcome is the one of the check and COMMIT, a late abort changes nothing.
      disarm();
      finish('commit');
      await this.#commit(lease, commit);
      this.#giveBackLater(lease, client);
      return result;
    } catch (error) {
      disarm();
      finish('rollback');
      // A statement may still be running: it is cancelled on the server, the connection is closed, never reused. The server rolls back.
      if (interrupted || lease.pending > 0) {
        lease.detach();
        await this.#cancel(client);
        await this.#destroy(client);
      } else await this.#rollback(lease, client);
      throw error;
    }
  }

  async #rollback(lease: Lease, client: pg.Client): Promise<void> {
    try {
      await lease.internal('ROLLBACK');
    } catch {
      lease.detach();
      await this.#destroy(client);
      return;
    }
    this.#giveBackLater(lease, client);
  }

  /**
   * #giveBack without the caller waiting for it (T-255): the outcome of the scope is known when COMMIT or ROLLBACK has answered. The
   * connection stays taken from the pool until DISCARD ALL has answered, so no other scope can get it earlier; close() waits for it.
   */
  #giveBackLater(lease: Lease, client: pg.Client): void {
    const returning: Promise<void> = this.#giveBack(lease, client).finally(() => {
      this.#returning.delete(returning);
    });
    this.#returning.add(returning);
  }

  /**
   * Nothing of the session survives the return to the pool: settings, advisory locks, prepared statements, cursors, LISTEN, temporary
   * tables and the sequence cache. A connection that cannot be emptied is closed. Never throws: the transaction is already over.
   */
  async #giveBack(lease: Lease, client: pg.Client): Promise<void> {
    let empty = false;
    try {
      empty = (await lease.internal('DISCARD ALL')).command === 'DISCARD';
    } catch {
      // Reported by nobody: the outcome of the scope is known, only the connection is lost.
    }
    lease.detach();
    if (empty) await this.#release(client);
    else await this.#destroy(client);
  }

  /** BEGIN and the context in one round trip (scope-sql.ts enterSql); the callback runs only for the expected role without superuser. */
  async #enter(lease: Lease, sql: string): Promise<void> {
    const results = await lease.batch(sql);
    const [begun, entered] = results;
    if (results.length !== 2 || begun?.command !== 'BEGIN' || entered?.rows.length !== 1) throw new DbError('unknown');
    const row = entered.rows[0];
    if (row?.role_name !== this.#role.name || row.is_super !== false || row.is_bypass !== this.#role.bypassRls) throw new DbError('wrong_role');
  }

  /**
   * The check of the context and COMMIT in one round trip (scope-sql.ts commitSql). Nothing is committed when the context is not exactly
   * the one the scope started with, the role is another one, or the transaction is aborted: the server fails the check, and COMMIT does
   * not run. A COMMIT that Postgres answers with ROLLBACK (no error) is a failure as well.
   */
  async #commit(lease: Lease, sql: string): Promise<void> {
    const results = await lease.batch(sql, (error) => (contextChanged(error) ? new DbError('context_changed') : toDbError(error)));
    const [verified, committed] = results;
    if (results.length !== 2 || committed?.command !== 'COMMIT') throw new DbError('aborted_transaction');
    // COMMIT runs only after the check passed; a row that says otherwise is a fault of scope-sql.ts, reported all the same.
    if (verified?.rows.length !== 1 || verified.rows[0]?.verified !== 1) throw new DbError('context_changed');
  }

  #scope(lease: Lease, transaction: Transaction): Scope<M> {
    let savepoints = 0;
    return {
      transaction,
      models: this.models,
      query: async (sql, values = []) => {
        try {
          return (await lease.guarded(sql, values)).rows;
        } catch (error) {
          throw toDbError(error);
        }
      },
      savepoint: async (fn) => {
        savepoints += 1;
        const name = `dozor_${savepoints}`;
        await lease.whileOpen(`SAVEPOINT ${name}`);
        try {
          const result = await fn();
          await lease.whileOpen(`RELEASE SAVEPOINT ${name}`);
          return result;
        } catch (error) {
          // A closed scope is rolled back as a whole, there is nothing to undo here.
          await lease.whileOpen(`ROLLBACK TO SAVEPOINT ${name}`).catch(() => undefined);
          throw outgoingError(error);
        }
      },
    };
  }
}

function uuidOrThrow(value: unknown): string {
  if (!isUuid(value)) throw new DbError('invalid_context');
  return value.toLowerCase();
}

function bounded(value: unknown, max: number): string {
  // A control character or a lone surrogate has no place in an address, a subject or a slug.
  if (typeof value !== 'string' || value === '' || value.length > max || [...value].some((c) => c < ' ') || Buffer.from(value).toString() !== value) {
    throw new DbError('invalid_context');
  }
  return value;
}

function lookupContext<K extends LookupKind>(kind: K, value: LookupValue[K]): Context {
  const raw: unknown = value;
  switch (kind) {
    case 'email':
      return { 'app.lookup_email': bounded(raw, 254) };
    case 'hash':
      if (!(raw instanceof Uint8Array) || raw.length !== 32) throw new DbError('invalid_context');
      return { 'app.lookup_hash': Buffer.from(raw).toString('hex') };
    case 'identity': {
      const provider: unknown = typeof raw === 'object' && raw !== null ? Reflect.get(raw, 'provider') : undefined;
      const subject: unknown = typeof raw === 'object' && raw !== null ? Reflect.get(raw, 'subject') : undefined;
      if (!OAUTH_PROVIDERS.some((known) => known === provider)) throw new DbError('invalid_context');
      return { 'app.lookup_identity': `${String(provider)}:${bounded(subject, 255)}` };
    }
    case 'public':
      return { 'app.lookup_public': bounded(raw, 253) };
    default:
      throw new DbError('invalid_context');
  }
}

/** The client of the product, role dozor_app. `defineModels` is called once for this database. */
export function createAppDatabase<M>(options: DatabaseOptions, defineModels: (sequelize: Sequelize) => M): AppDatabase<M> {
  const engine = new Engine(options, { name: 'dozor_app', bypassRls: false }, defineModels);
  async function tenant<T>(
    orgId: string,
    second: TenantOptions | ((scope: TenantScope<M>) => Promise<T>),
    third?: (scope: TenantScope<M>) => Promise<T>,
  ): Promise<T> {
    const [given, fn] = typeof second === 'function' ? [{}, second] : [second, third];
    if (fn === undefined) throw new DbError('invalid_context');
    const org = uuidOrThrow(orgId);
    const userId: unknown = 'userId' in given ? given.userId : undefined;
    const context = { 'app.org_id': org, ...(userId === undefined ? {} : { 'app.user_id': uuidOrThrow(userId) }) };
    return engine.run(context, (scope) => fn({ ...scope, orgId: org }), given);
  }
  return {
    models: engine.models,
    tenant,
    async user(userId, fn, scopeOptions = {}) {
      const id = uuidOrThrow(userId);
      return engine.run({ 'app.user_id': id }, (scope) => fn({ ...scope, userId: id }), scopeOptions);
    },
    async lookup(kind, value, fn, scopeOptions = {}) {
      return engine.run(lookupContext(kind, value), fn, scopeOptions);
    },
    close: () => engine.close(),
  };
}

/** The client of the admin API, role dozor_operator (Q-98). `defineModels` is called once for this database. */
export function createOperatorDatabase<M>(options: DatabaseOptions, defineModels: (sequelize: Sequelize) => M): OperatorDatabase<M> {
  const engine = new Engine(options, { name: 'dozor_operator', bypassRls: false }, defineModels);
  return {
    models: engine.models,
    async operator(operatorId, fn, scopeOptions = {}) {
      const id = uuidOrThrow(operatorId);
      return engine.run({ 'app.operator_id': id }, (scope) => fn({ ...scope, operatorId: id }), scopeOptions);
    },
    async lookup(credentialHash, fn, scopeOptions = {}) {
      return engine.run(lookupContext('hash', credentialHash), fn, scopeOptions);
    },
    close: () => engine.close(),
  };
}

export function createSystemDatabase<M>(options: DatabaseOptions, defineModels: (sequelize: Sequelize) => M): SystemDatabase<M> {
  const engine = new Engine(options, { name: 'dozor_system', bypassRls: true }, defineModels);
  return {
    models: engine.models,
    system: async (fn, scopeOptions = {}) => engine.run({}, fn, scopeOptions),
    close: () => engine.close(),
  };
}
