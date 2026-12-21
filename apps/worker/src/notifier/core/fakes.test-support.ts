// Fakes of the unit tests: a database that answers the statements of rows.ts, a logger that keeps its lines.
import type { Row } from '@dozor/database/client';
import type { Logger } from '../../logger.ts';
import type { Query, SavepointTenantRunner, SystemRunner, TenantRunner } from './rows.ts';

export interface Statement {
  readonly sql: string;
  readonly values: readonly unknown[];
}

export type Answer = (sql: string, values: readonly unknown[]) => Row[] | undefined;

/** Answers `SELECT now()` with `now`, everything else through `answer` (undefined: no rows). Keeps every statement. */
export function fakeQuery(now: () => number, answer: Answer = () => undefined): { query: Query; statements: Statement[] } {
  const statements: Statement[] = [];
  const query: Query = (sql, values = []) => {
    statements.push({ sql, values });
    if (sql === 'SELECT now() AS now') return Promise.resolve([{ now: new Date(now()) }]);
    return Promise.resolve(answer(sql, values) ?? []);
  };
  return { query, statements };
}

export function fakeSystem(query: Query): SystemRunner {
  return { system: (fn) => fn({ query }) };
}

export function fakeTenant(query: Query): TenantRunner & { readonly orgs: string[] } {
  const orgs: string[] = [];
  return {
    orgs,
    tenant: (orgId, _options, fn) => {
      orgs.push(orgId);
      return fn({ query });
    },
  };
}

/**
 * fakeTenant with a savepoint (what the fan-out needs, T-380). The savepoint runs the part; when the part throws, the statements it made
 * are taken out of `statements` (when given), as a rollback to the savepoint undoes them, kept in `rolledBack`, and the error goes on.
 */
export function fakeSavepointTenant(
  query: Query,
  statements?: Statement[],
): SavepointTenantRunner & { readonly orgs: string[]; readonly rolledBack: Statement[][] } {
  const orgs: string[] = [];
  const rolledBack: Statement[][] = [];
  const savepoint = async <T,>(fn: () => Promise<T>): Promise<T> => {
    const mark = statements?.length ?? 0;
    try {
      return await fn();
    } catch (error) {
      rolledBack.push(statements === undefined ? [] : statements.splice(mark));
      throw error;
    }
  };
  return {
    orgs,
    rolledBack,
    tenant: (orgId, _options, fn) => {
      orgs.push(orgId);
      return fn({ query, savepoint });
    },
  };
}

export interface Line {
  readonly level: 'info' | 'warn' | 'error';
  readonly event: string;
  readonly fields: Readonly<Record<string, unknown>>;
}

export function memoryLogger(): Logger & { readonly lines: Line[]; events(): string[] } {
  const lines: Line[] = [];
  return {
    lines,
    events: () => lines.map((line) => line.event),
    info: (event, fields = {}) => lines.push({ level: 'info', event, fields }),
    warn: (event, fields = {}) => lines.push({ level: 'warn', event, fields }),
    error: (event, _error, fields = {}) => lines.push({ level: 'error', event, fields }),
  };
}
