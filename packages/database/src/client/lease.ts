import type { Client, QueryResult } from 'pg';
import { DbError, quietDriverError, toDbError } from './errors.ts';
import { statementProblem } from './sql-guard.ts';

export type Row = Record<string, unknown>;
type Callback = (error: Error | null, result?: QueryResult<Row>) => void;

/** A result of pg: a command tag and rows. */
function isResult(value: unknown): value is QueryResult<Row> {
  if (typeof value !== 'object' || value === null) return false;
  const rows: unknown = Reflect.get(value, 'rows');
  return typeof Reflect.get(value, 'command') === 'string' && Array.isArray(rows) && rows.every((row) => typeof row === 'object' && row !== null);
}

/** What Sequelize and the callback get instead of the connection: it can run statements until the scope ends, and nothing else. */
export interface LeaseHandle {
  /** Written by Sequelize for nested transactions. */
  uuid: string | undefined;
  /** The signature Sequelize calls: (sql, callback) or (sql, parameters, callback). */
  query(sql: string, second: readonly unknown[] | Callback, third?: Callback): void;
}

/**
 * The connection of one scope.
 *  - a statement is checked (sql-guard.ts) and sent with the extended protocol, where the server accepts only ONE statement; only the
 *    scope's own statements (`batch`, built by scope-sql.ts) go out as one simple query of several;
 *  - statements run one after another;
 *  - after `close()` every statement of the caller is refused, also from a callback that still runs after a timeout;
 *  - after `detach()`, before the connection goes back to the pool, the lease has no connection any more: nothing kept by the caller
 *    can reach its next user;
 *  - driver errors lose every value before anybody sees them.
 */
export class Lease {
  readonly handle: LeaseHandle;
  #client: Client | null;
  #open = true;
  #pending = 0;
  #tail: Promise<unknown> = Promise.resolve();

  constructor(client: Client) {
    this.#client = client;
    this.handle = {
      uuid: undefined,
      query: (sql, second, third) => {
        const callback = typeof second === 'function' ? second : third;
        if (callback === undefined) throw new DbError('forbidden_statement');
        this.guarded(sql, typeof second === 'function' ? [] : second).then(
          (result) => {
            callback(null, result);
          },
          (error: unknown) => {
            callback(error instanceof Error ? error : new DbError('unknown'));
          },
        );
      },
    };
  }

  get pending(): number {
    return this.#pending;
  }

  close(): void {
    this.#open = false;
  }

  detach(): void {
    this.#open = false;
    this.#client = null;
  }

  /** A statement of the caller. Rejects with an error without values. */
  async guarded(sql: string, values: readonly unknown[]): Promise<QueryResult<Row>> {
    if (!this.#open) throw quietDriverError(new DbError('scope_closed'));
    if (typeof sql !== 'string' || statementProblem(sql) !== null) throw quietDriverError(new DbError('forbidden_statement'));
    try {
      return await this.#serial(sql, values, true);
    } catch (error) {
      throw quietDriverError(error);
    }
  }

  /** A statement of the scope itself for the caller: savepoints. Not checked, refused after close(). */
  async whileOpen(sql: string): Promise<void> {
    if (!this.#open) throw new DbError('scope_closed');
    try {
      await this.#serial(sql, [], true);
    } catch (error) {
      throw toDbError(error);
    }
  }

  /** ROLLBACK, DISCARD ALL: not checked, works until detach(). */
  async internal(sql: string, values: readonly unknown[] = []): Promise<QueryResult<Row>> {
    try {
      return await this.#serial(sql, values, false);
    } catch (error) {
      throw toDbError(error);
    }
  }

  /**
   * Statements of the scope itself that go out in ONE simple query (scope-sql.ts: BEGIN with the context, the check with COMMIT): one
   * round trip, one result per statement. Never with values and never for the caller; not checked, works until detach(). The server stops
   * at the first error and skips the rest. `toError` makes the DbError of a driver error.
   */
  async batch(sql: string, toError: (error: unknown) => DbError = toDbError): Promise<QueryResult<Row>[]> {
    let result: unknown;
    try {
      result = await this.#serial(sql, [], false, 'simple');
    } catch (error) {
      throw toError(error);
    }
    const results: readonly unknown[] = Array.isArray(result) ? result : [result];
    if (!results.every(isResult)) throw new DbError('unknown');
    return results.filter(isResult);
  }

  #serial(text: string, values: readonly unknown[], needsOpen: boolean, mode: 'extended' | 'simple' = 'extended'): Promise<QueryResult<Row>> {
    this.#pending += 1;
    const run = this.#tail.then(() => {
      const client = this.#client;
      if (client === null || (needsOpen && !this.#open)) throw new DbError('scope_closed');
      // A variable, because the types of pg do not know `queryMode`. Without values and without a mode pg sends a simple query.
      const config = mode === 'simple' ? { text } : { text, values: [...values], queryMode: 'extended' };
      return client.query<Row>(config);
    });
    const done = (): void => {
      this.#pending -= 1;
    };
    this.#tail = run.then(done, done);
    return run;
  }
}
