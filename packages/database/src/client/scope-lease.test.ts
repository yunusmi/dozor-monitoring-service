// Lease.batch (T-255): the scope's own statements in one simple query, never the caller's.
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { DbError } from './errors.ts';
import { Lease } from './lease.ts';

const result = (command: string, rows: object[] = []): object => ({ command, rows, rowCount: rows.length, fields: [], oid: 0 });

/** A client that is never connected: its query answers with `answer` and keeps what it was given. */
function fakeClient(answer: (config: unknown) => Promise<unknown>): { client: pg.Client; configs: unknown[] } {
  const client = new pg.Client();
  const configs: unknown[] = [];
  Object.defineProperty(client, 'query', {
    value: (config: unknown) => {
      configs.push(config);
      return answer(config);
    },
  });
  return { client, configs };
}

const codeOf = async (work: () => Promise<unknown>): Promise<unknown> =>
  work().then(
    () => 'ok',
    (error: unknown) => (error instanceof DbError ? error.code : error),
  );

describe('Lease.batch', () => {
  it('sends a simple query: no values, no extended mode, one result per statement', async () => {
    const { client, configs } = fakeClient(() => Promise.resolve([result('BEGIN'), result('SELECT', [{ role_name: 'dozor_app' }])]));
    const lease = new Lease(client);
    const results = await lease.batch('BEGIN; SELECT 1');
    expect(results.map((r) => r.command)).toEqual(['BEGIN', 'SELECT']);
    expect(configs).toEqual([{ text: 'BEGIN; SELECT 1' }]);
    // The caller's statements keep the extended protocol.
    await lease.internal('SELECT $1', [1]).catch(() => undefined);
    expect(configs[1]).toEqual({ text: 'SELECT $1', values: [1], queryMode: 'extended' });
  });

  it('one result of a single statement is a list of one', async () => {
    const { client } = fakeClient(() => Promise.resolve(result('COMMIT')));
    expect((await new Lease(client).batch('COMMIT')).map((r) => r.command)).toEqual(['COMMIT']);
  });

  it('an answer that is not a result is refused', async () => {
    for (const answer of [undefined, null, 'x', [result('BEGIN'), {}], { command: 'SELECT', rows: [1] }, { command: 1, rows: [] }]) {
      const { client } = fakeClient(() => Promise.resolve(answer));
      expect(await codeOf(() => new Lease(client).batch('BEGIN; SELECT 1'))).toBe('unknown');
    }
  });

  it('a driver error goes through the given mapping, and loses its values by default', async () => {
    const driverError = Object.assign(new Error('secret value in the text'), { code: '22P02', severity: 'ERROR' });
    const { client } = fakeClient(() => Promise.reject(driverError));
    const lease = new Lease(client);
    const error = await lease.batch('SELECT 1; COMMIT').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DbError);
    expect(error).toMatchObject({ code: 'invalid_value', sqlState: '22P02' });
    expect(String(error)).not.toContain('secret');
    expect(await codeOf(() => lease.batch('SELECT 1; COMMIT', () => new DbError('context_changed')))).toBe('context_changed');
  });

  it('runs after the statements before it, works after close() and not after detach()', async () => {
    const order: string[] = [];
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { client } = fakeClient(async (config) => {
      const text = String(Reflect.get(config as object, 'text'));
      order.push(`start ${text}`);
      if (text === 'first') await gate;
      order.push(`end ${text}`);
      return result('SELECT');
    });
    const lease = new Lease(client);
    const first = lease.internal('first');
    const second = lease.batch('second; third');
    expect(lease.pending).toBe(2);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(order).toEqual(['start first']);
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(['start first', 'end first', 'start second; third', 'end second; third']);
    expect(lease.pending).toBe(0);
    lease.close();
    expect((await lease.batch('ROLLBACK')).map((r) => r.command)).toEqual(['SELECT']);
    lease.detach();
    expect(await codeOf(() => lease.batch('ROLLBACK'))).toBe('scope_closed');
  });

  it('is not reachable through the handle of the caller', async () => {
    const { client, configs } = fakeClient(() => Promise.resolve(result('SELECT')));
    const lease = new Lease(client);
    expect(Object.keys(lease.handle)).toEqual(['uuid', 'query']);
    const error = await new Promise<unknown>((resolve) => {
      lease.handle.query('SELECT 1; COMMIT', (e) => {
        resolve(e);
      });
    });
    expect(error).toMatchObject({ dozorCode: 'forbidden_statement' });
    expect(configs).toEqual([]);
  });
});
