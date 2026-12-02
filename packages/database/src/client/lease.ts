import type { Client, QueryResult } from 'pg';
import { DbError, quietDriverError, toDbError } from './errors.ts';
import { statementProblem } from './sql-guard.ts';

export type Row = Record<string, unknown>;
type Callback = (error: Error | null, result?: QueryResult<Row>) => void;

/** What Sequelize and the callback get instead of the connection: it can run statements until the scope ends, and nothing else. */
export interface LeaseHandle {
  /** Written by Sequelize for nested transactions. */
  uuid: string | undefined;
  /** The signature Sequelize calls: (sql, callback) or (sql, parameters, callback). */
  query(sql: string, second: readonly unknown[] | Callback, third?: Callback): void;
}

/**
 * The connection of one scope.
 *  - a statement is checked (sql-guard.ts) and sent with the extended protocol, where the server accepts only ONE statement;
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

  /** BEGIN, settings, COMMIT, ROLLBACK: not checked, works until detach(). */
  async internal(sql: string, values: readonly unknown[] = []): Promise<QueryResult<Row>> {
    try {
      return await this.#serial(sql, values, false);
    } catch (error) {
      throw toDbError(error);
    }
  }

  #serial(text: string, values: readonly unknown[], needsOpen: boolean): Promise<QueryResult<Row>> {
    this.#pending += 1;
    const run = this.#tail.then(() => {
      const client = this.#client;
      if (client === null || (needsOpen && !this.#open)) throw new DbError('scope_closed');
      // A variable, because the types of pg do not know `queryMode`.
      const config = { text, values: [...values], queryMode: 'extended' };
      return client.query<Row>(config);
    });
    const done = (): void => {
      this.#pending -= 1;
    };
    this.#tail = run.then(done, done);
    return run;
  }
}
