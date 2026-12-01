// PG* variables of the process must not reach the connection: pg reads them for everything that is not given.
import { afterEach, describe, expect, it } from 'vitest';
import { type App, appDatabase, createCompany, MAIN, raw } from './support.ts';

const NOWHERE = {
  PGHOST: '192.0.2.1',
  PGPORT: '1',
  PGUSER: 'postgres',
  PGPASSWORD: 'wrong',
  PGDATABASE: 'postgres',
  PGSSLMODE: 'require',
  PGREPLICATION: 'database',
  PGAPPNAME: 'from-environment',
  PGCLIENT_ENCODING: 'SQL_ASCII',
  PGBINARY: 'true',
  PGCONNECT_TIMEOUT: '1',
  PGSSLNEGOTIATION: 'direct',
  PGOPTIONS: '-c app.org_id=0190a000-0000-7000-8000-000000000000 -c search_path=pg_temp -c statement_timeout=1 -c row_security=off',
  PGSERVICE: 'nowhere',
  PGTZ: 'Asia/Tokyo',
};
let app: App | null = null;

afterEach(async () => {
  for (const key of Object.keys(NOWHERE)) Reflect.deleteProperty(process.env, key);
  await app?.close();
  app = null;
});

describe('PG* variables', () => {
  it.each(Object.keys(NOWHERE))('%s has no influence', async (key) => {
    process.env[key] = NOWHERE[key as keyof typeof NOWHERE];
    app = appDatabase({ poolMax: 1 });
    const company = await createCompany(app);
    const rows = await app.tenant(company.orgId, (scope) =>
      raw(scope, `SELECT current_database()::text AS db, current_user::text AS role, current_setting('application_name') AS app,
                    current_setting('search_path') AS path, current_setting('client_encoding') AS encoding,
                    current_setting('row_security') AS rls, current_setting('app.org_id') AS org, 1::int8 AS big, now() AS time`),
    );
    expect(rows[0]).toMatchObject({
      db: MAIN,
      role: 'dozor_app',
      app: 'dozor-integration',
      path: 'public,pg_temp',
      encoding: 'UTF8',
      rls: 'on',
      org: company.orgId,
      big: '1',
    });
    expect(rows[0]?.time).toBeInstanceOf(Date);
  });

  it('all of them together have no influence', async () => {
    Object.assign(process.env, NOWHERE);
    app = appDatabase();
    expect(await app.lookup('email', 'nobody@example.invalid', ({ query }) => query('SELECT current_user::text AS role'))).toEqual([{ role: 'dozor_app' }]);
  });
});
