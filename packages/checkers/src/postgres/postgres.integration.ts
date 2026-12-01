// Against a real PostgreSQL: DOZOR_TEST_PG_URL=postgresql://user:password@127.0.0.1:port/database (see integration.config.ts).
import { describe, expect, it } from 'vitest';
import type { Dial } from '../data-shared/index.ts';
import { requiredUrl } from '../data-shared/testing/integration.config.ts';
import { POSTGRES_OPTIONS } from '../data-shared/testing/options.ts';
import { runPostgres } from './index.ts';

const url = requiredUrl('DOZOR_TEST_PG_URL');
const password = decodeURIComponent(url.password);
const base = {
  host: 'db.integration.example',
  port: Number(url.port),
  db: url.pathname.slice(1),
  user: decodeURIComponent(url.username),
  password: { secret: 'pg' },
  ssl: false,
  reject_unauthorized: true,
};
const dial: Dial = () => Promise.resolve({ ok: true, address: url.hostname });
const options = { ...POSTGRES_OPTIONS, clock: { now: () => Date.now() }, dial, timeoutMs: 10_000 };

describe('postgres checker against a real server', () => {
  it('passes (SCRAM, read-only transaction, statement timeout) and reports the version', async () => {
    const r = await runPostgres(base, { password }, options);
    expect(r.error).toBeNull();
    expect(r.payload).toEqual({ server_version: expect.stringMatching(/^\d+\.\d+$/) as string, ssl: false, tls_version: null, read_only: true });
    expect(JSON.stringify(r)).not.toContain(password);
  });

  it('is stable over many runs one after another and at once', async () => {
    for (let i = 0; i < 20; i += 1) expect((await runPostgres(base, { password }, options)).error).toBeNull();
    const many = await Promise.all(Array.from({ length: 10 }, () => runPostgres(base, { password }, options)));
    expect(many.map((r) => r.error)).toEqual(Array.from({ length: 10 }, () => null));
  });

  it('reports a wrong password, an unknown user and an unknown database', async () => {
    const wrong = await runPostgres(base, { password: `${password}-wrong` }, options);
    expect(wrong.error).toEqual({ code: 'auth_failed', params: {} });
    expect((await runPostgres({ ...base, user: 'dozor_no_such_user_t072' }, { password }, options)).error?.code).toBe('auth_failed');
    expect((await runPostgres({ ...base, db: 'dozor_no_such_db_t072' }, { password }, options)).error?.code).toBe('database_not_found');
  });

  it('does not go on without TLS on a server that has none', async () => {
    expect((await runPostgres({ ...base, ssl: true }, { password }, options)).error?.code).toBe('tls_unsupported');
  });
});
