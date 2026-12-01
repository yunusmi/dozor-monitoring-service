import type { Client, QueryResult } from 'pg';
import { DbError, quietDriverError, toDbError } from './errors.ts';
import { statementProblem } from './sql-guard.ts';

export type Row = Record<string, unknown>;
type Callback = (error: Error | null, result?: QueryResult<Row>) => void;

/**
 * What Sequelize and the callback get instead of the connection: it can run statements until the scope ends, and nothing else.
 *  - a statement is checked (sql-guard.ts) and sent with the extended protocol, where the server accepts only ONE statement;
 *  - statements run one after another;
 *  - after `close()` every statement is refused, also from a callback that still runs after a timeout: it can never reach the
 *    next user of the connection;
 *  - driver errors lose every value before anybody sees them.
 */
export class Lease {
  /** Written by Sequelize for nested transactions. */
  uuid: string | undefined = undefined;
  readonly #client: Client;
  #open = true;
  #pending = 0;
  #tail: Promise<unknown> = Promise.resolve();

  constructor(client: Client) {
    this.#client = client;
  }

  get open(): boolean {
    return this.#open;
  }

  get pending(): number {
    return this.#pending;
  }

  close(): void {
    this.#open = false;
  }

  /** The signature Sequelize calls: (sql, callback) or (sql, parameters, callback). */
  query(sql: string, second: readonly unknown[] | Callback, third?: Callback): void {
    const callback = typeof second === 'function' ? second : third;
    const values = typeof second === 'function' ? [] : second;
    if (callback === undefined) throw new DbError('forbidden_statement');
    this.guarded(sql, values).then(
      (result) => {
        callback(null, result);
      },
      (error: unknown) => {
        callback(error instanceof Error ? error : new DbError('unknown'));
      },
    );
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

  /** A statement of the scope itself: BEGIN, settings, savepoints, COMMIT. Not checked, also after close(). */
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
      if (needsOpen && !this.#open) throw new DbError('scope_closed');
      // A variable, because the types of pg do not know `queryMode`.
      const config = { text, values: [...values], queryMode: 'extended' };
      return this.#client.query<Row>(config);
    });
    const done = (): void => {
      this.#pending -= 1;
    };
    this.#tail = run.then(done, done);
    return run;
  }
}
