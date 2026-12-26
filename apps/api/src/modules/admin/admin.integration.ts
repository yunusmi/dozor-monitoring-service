// The operator API (T-198) against the real database of a slot (config: test/vitest.integration.config.ts; the global setup migrates the
// first slot fresh, so the operator registry is empty when this file starts). The operator side runs as dozor_operator (role of
// infra/dev/operator-roles.sql, `db.sh roles`), the companies side as dozor_app; people come from the header way of test/support.ts and
// API tokens from the real tokens module.
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { AuditResponse, AbuseFlag, AbuseFlagsResponse, CompaniesResponse, HealthSnapshot, RegionsResponse, SignupsResponse } from '@dozor/contracts/admin';
import { parseKeyring } from '@dozor/crypto/keyring';
import { createOperatorDatabase, type DatabaseOptions } from '@dozor/database/client';
import { defineOperatorModels } from '@dozor/database/models/operator';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HOST, MAIN, PORT } from '../../../test/slots.ts';
import { appDatabase, type Company, createCompany, createPerson, itModule, KEY, type Person } from '../../../test/support.ts';
import { createApi } from '../../app/bootstrap.ts';
import { operatorDatabaseOptions } from '../../app/config.ts';
import type { ApiDatabase, OperatorApiDatabase } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import { apiModule as tokens } from '../tokens/module.ts';
import { runCli } from './cli/cli.ts';
import { disableOperator, issueOperator, RegistryError, rotateOperator } from './cli/registry.ts';
import { apiModule as admin } from './module.ts';

/** Development password of dozor_operator (infra/dev/operator-roles.sql); it exists on the local stand only. */
const OPERATOR_URL = `postgresql://dozor_operator:dev-only-operator@${HOST}:${PORT}/${MAIN}`;

function operatorOptions(): DatabaseOptions {
  const options = operatorDatabaseOptions(OPERATOR_URL, undefined);
  if (options === null) throw new Error('no operator options');
  return options;
}

let db: ApiDatabase;
let operators: OperatorApiDatabase;
let withOperators: INestApplication;
let withoutOperators: INestApplication;
let base = '';
let baseWithout = '';
let owner: Person;
let company: Company;
let apiToken = '';
/** The first operator (issued with no actor) and a second one issued by it. */
let first = { operatorId: '', credential: '' };
let second = { operatorId: '', credential: '' };

async function start(operatorDatabase: OperatorApiDatabase | null): Promise<{ app: INestApplication; base: string }> {
  const app = await createApi({
    database: db,
    operatorDatabase,
    keyring: parseKeyring(KEY),
    logger: createLogger(() => undefined),
    modules: [itModule, tokens, admin],
  });
  await app.listen(0, '127.0.0.1');
  return { app, base: (await app.getUrl()).replace('[::1]', '127.0.0.1') };
}

interface Answer {
  readonly status: number;
  readonly body: Record<string, unknown> & { error?: { code: string; message: string } };
}

async function call(at: string, path: string, headers: Readonly<Record<string, string>> = {}, method = 'GET'): Promise<Answer> {
  const response = await fetch(`${at}${path}`, { method, headers });
  const text = await response.text();
  return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as Answer['body']) };
}

const asOperator = (credential: string): Record<string, string> => ({ authorization: `Bearer ${credential}` });

interface AuditRow {
  readonly operatorId: string;
  readonly action: string;
  readonly objectType: string;
  readonly objectId: string | null;
  readonly orgId: string | null;
}

/** operator_audit_log as an operator reads it, oldest first. */
async function auditRows(): Promise<AuditRow[]> {
  return operators.operator(first.operatorId, async ({ models, transaction }) => {
    const rows = await models.OperatorAuditLog.findAll({ order: [['at', 'ASC'], ['id', 'ASC']], transaction });
    return rows.map((r) => ({ operatorId: r.operatorId, action: r.action, objectType: r.objectType, objectId: r.objectId, orgId: r.orgId }));
  });
}

beforeAll(async () => {
  db = appDatabase();
  operators = createOperatorDatabase(operatorOptions(), defineOperatorModels);
  owner = await createPerson(db);
  company = await createCompany(db, owner);
  ({ app: withOperators, base } = await start(operators));
  ({ app: withoutOperators, base: baseWithout } = await start(null));
  const created = await fetch(`${base}/api/v1/orgs/${company.orgId}/api-tokens`, {
    method: 'POST',
    headers: { 'x-test-user': owner.userId, 'idempotency-key': randomUUID(), 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'CI', scopes: ['incidents:read'], env_scope: null, expires_at: null }),
  });
  expect(created.status).toBe(201);
  apiToken = String(((await created.json()) as { token: string }).token);
  // The prefix follows the scopes (dz_rd_ for a read-only token); never the operator one.
  expect(apiToken).toMatch(/^dz_[a-z]{2}_/);
  expect(apiToken.startsWith('dz_op_')).toBe(false);
});

afterAll(async () => {
  await withOperators.close();
  await withoutOperators.close();
  await operators.close();
  await db.close();
});

describe('the operators registry command (audited, the credential shown once and stored as a hash)', () => {
  it('the first operator is issued with no actor, once; every further one needs an enabled operator', async () => {
    first = await issueOperator(operators, 'First operator', null);
    expect(first.credential).toMatch(/^dz_op_[A-Za-z0-9_-]{43}$/);
    await expect(issueOperator(operators, 'Another first', null)).rejects.toMatchObject({ code: 'not_empty' });
    second = await issueOperator(operators, 'Second operator', first.credential);
    await expect(issueOperator(operators, 'By a stranger', `dz_op_${'A'.repeat(43)}`)).rejects.toMatchObject({ code: 'actor_refused' });
    // Only the hash is stored: no column holds the credential.
    const stored = await operators.operator(first.operatorId, ({ query }) => query('SELECT encode(credential_hash, \'hex\') AS h, name FROM operators ORDER BY created_at'));
    expect(JSON.stringify(stored)).not.toContain(first.credential.slice(6));
    expect(stored).toHaveLength(2);
    const rows = await auditRows();
    expect(rows.map((r) => [r.operatorId, r.action, r.objectId])).toEqual([
      [first.operatorId, 'operator.issue', first.operatorId],
      [first.operatorId, 'operator.issue', second.operatorId],
    ]);
  });

  it('the command prints the new credential once and exits 0; a refusal is exit 1 and prints no credential', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const io = { out: (l: string) => void out.push(l), err: (l: string) => void err.push(l), open: (o: DatabaseOptions) => createOperatorDatabase(o, defineOperatorModels) };
    const env = { DATABASE_OPERATOR_URL: OPERATOR_URL, DOZOR_OPERATOR_CREDENTIAL: first.credential };
    expect(await runCli(['issue', '--name', 'Third operator'], env, io)).toBe(0);
    const printed = out.join('\n').match(/dz_op_[A-Za-z0-9_-]{43}/g) ?? [];
    expect(printed).toHaveLength(1);
    expect(await runCli(['issue', '--name', 'Nobody'], { DATABASE_OPERATOR_URL: OPERATOR_URL }, io)).toBe(1);
    expect(err.join('\n')).toContain('not_empty');
    expect(err.join('\n')).not.toMatch(/dz_op_/);
    const third = out[0]?.replace('operator ', '') ?? '';
    expect(await runCli(['disable', '--id', third], env, io)).toBe(0);
    expect((await auditRows()).slice(-2).map((r) => [r.action, r.objectId])).toEqual([
      ['operator.issue', third],
      ['operator.disable', third],
    ]);
    expect((await call(base, '/api/admin/v1/health', asOperator(printed[0] ?? ''))).status).toBe(401);
  });
});

describe('admin routes are a request target of their own', () => {
  const ADMIN_PATHS = (): readonly [string, string][] => [
    ['GET', '/api/admin/v1/health'],
    ['GET', '/api/admin/v1/regions'],
    ['GET', '/api/admin/v1/companies/' + company.orgId + '/limits'],
    ['GET', '/api/admin/v1/companies'],
    ['GET', '/api/admin/v1/audit'],
    ['GET', '/api/admin/v1/signups'],
    ['GET', '/api/admin/v1/abuse-flags'],
    ['GET', `/api/admin/v1/companies/${company.orgId}/flags`],
    ['PUT', `/api/admin/v1/companies/${company.orgId}/flags/check_burst`],
    ['DELETE', `/api/admin/v1/companies/${company.orgId}/flags/check_burst`],
  ];

  it('a company owner and a real API token get not_found on every admin route, as for a path that does not exist; nothing is audited', async () => {
    const before = (await auditRows()).length;
    const missing = await call(base, '/api/admin/v1/no-such-route', { 'x-test-user': owner.userId });
    expect(missing.status).toBe(404);
    for (const at of [base, baseWithout]) {
      for (const [method, path] of ADMIN_PATHS()) {
        for (const headers of [{ 'x-test-user': owner.userId }, { authorization: `Bearer ${apiToken}` }, {}]) {
          const answer = await call(at, path, headers, method);
          expect(answer.status, `${method} ${path}`).toBe(404);
          expect(answer.body).toEqual(missing.body);
        }
      }
    }
    expect((await auditRows()).length).toBe(before);
    // The same owner reaches the routes of companies.
    expect((await call(base, '/api/v1/it/environments', { 'x-test-user': owner.userId, 'x-dozor-org': company.orgId })).status).toBe(200);
  });

  it('an operator credential is not_found on the routes of companies, and is never tried as a person or a token', async () => {
    for (const path of ['/api/v1/it/environments', `/api/v1/orgs/${company.orgId}/api-tokens`]) {
      const answer = await call(base, path, { ...asOperator(first.credential), 'x-test-user': owner.userId, 'x-dozor-org': company.orgId });
      expect(answer.status, path).toBe(404);
      expect(answer.body.error?.code).toBe('not_found');
    }
  });

  it('health: the real aggregates as the panel reads them, one audit row of the operator', async () => {
    const answer = await call(base, '/api/admin/v1/health', asOperator(second.credential));
    expect(answer.status).toBe(200);
    const health = HealthSnapshot.parse(answer.body);
    expect(health.components.map((c) => c.name)).toEqual(expect.arrayContaining(['api', 'postgres', 'agents', 'scheduler']));
    const last = (await auditRows()).at(-1);
    expect(last).toMatchObject({ operatorId: second.operatorId, action: 'admin.health', objectType: 'health' });
  });

  it('reads a single company through the operator aggregate and audits limits', async () => {
    const answer = await call(base, '/api/admin/v1/companies/' + company.orgId + '/limits', asOperator(first.credential));
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ org_id: company.orgId, checks_total: 0, unverified_checks: 0, max_unverified_checks: 20, min_interval_seconds: 300 });
    expect((await auditRows()).at(-1)).toMatchObject({ operatorId: first.operatorId, action: 'admin.companies.limits' });
  });

  it('regions: the real operator aggregate includes the company region and the read is audited', async () => {
    const answer = await call(base, '/api/admin/v1/regions', asOperator(first.credential));
    expect(answer.status).toBe(200);
    const region = RegionsResponse.parse(answer.body).items.find((r) => r.region === 'eu');
    expect(region?.checks).toBeGreaterThanOrEqual(0);
    expect(region?.runs_per_minute).toBeGreaterThanOrEqual(0);
    expect(region?.probes).toBeNull();
    expect((await auditRows()).at(-1)).toMatchObject({ operatorId: first.operatorId, action: 'admin.regions', objectType: 'regions' });
  });

  it('companies and sign-ups: the company of the slot with its counts; each read audited', async () => {
    const answer = await call(base, '/api/admin/v1/companies?region=eu&limit=500', asOperator(first.credential));
    expect(answer.status).toBe(200);
    const page = CompaniesResponse.parse(answer.body);
    const row = page.companies.find((c) => c.id === company.orgId);
    expect(row).toMatchObject({ slug: company.slug, region: 'eu', members: 1, deleting: false });
    expect(page.totals.companies).toBeGreaterThanOrEqual(1);
    const signups = await call(base, '/api/admin/v1/signups', asOperator(first.credential));
    expect(signups.status).toBe(200);
    SignupsResponse.parse(signups.body);
    expect((await auditRows()).slice(-2).map((r) => r.action)).toEqual(['admin.companies', 'admin.signups']);
  });

  it('reads the operator log with an exclusive cursor, even as the read itself creates a new entry', async () => {
    await call(base, '/api/admin/v1/regions', asOperator(first.credential));
    await call(base, '/api/admin/v1/regions', asOperator(first.credential));
    const url = '/api/admin/v1/audit?limit=1';
    const page = AuditResponse.parse((await call(base, url, asOperator(first.credential))).body);
    expect(page.next_cursor).toBeTruthy();
    expect(page.items[0]?.id).toBe(page.next_cursor);
    const next = AuditResponse.parse((await call(base, url + '&cursor=' + String(page.next_cursor), asOperator(first.credential))).body);
    expect(next.items).toHaveLength(1);
    expect(next.items[0]?.id).not.toBe(page.next_cursor);
    expect((await auditRows()).at(-1)?.action).toBe('admin.audit');
  });

  it('abuse flags: set, list, clear, each in the audit with the company; a company that does not exist commits nothing', async () => {
    const path = `/api/admin/v1/companies/${company.orgId}/flags/check_burst`;
    const set = await call(base, path, asOperator(first.credential), 'PUT');
    expect(set.status).toBe(200);
    expect(AbuseFlag.parse(set.body)).toMatchObject({ org_id: company.orgId, flag: 'check_burst', cleared_at: null });
    const open = AbuseFlagsResponse.parse((await call(base, '/api/admin/v1/abuse-flags', asOperator(first.credential))).body);
    expect(open.items.find((item) => item.org_id === company.orgId)?.slug).toBe(company.slug);
    expect(open.items.map((f) => [f.org_id, f.flag])).toContainEqual([company.orgId, 'check_burst']);
    const listed = await call(base, '/api/admin/v1/companies?region=all&limit=500', asOperator(first.credential));
    expect(CompaniesResponse.parse(listed.body).companies.find((c) => c.id === company.orgId)?.flags).toEqual(['check_burst']);

    expect((await call(base, path, asOperator(first.credential), 'DELETE')).status).toBe(204);
    expect((await call(base, path, asOperator(first.credential), 'DELETE')).body.error?.code).toBe('not_found');
    // Cleared by the first operator: the second one cannot reopen it (the database refuses), nothing commits.
    const before = (await auditRows()).length;
    expect((await call(base, path, asOperator(second.credential), 'PUT')).body.error?.code).toBe('invalid_state');
    expect((await call(base, `/api/admin/v1/companies/${randomUUID()}/flags/port_scan`, asOperator(first.credential), 'PUT')).body.error?.code).toBe('not_found');
    expect((await auditRows()).length).toBe(before);

    const flags = (await auditRows()).filter((r) => r.objectType === 'abuse_flag');
    expect(flags.map((r) => [r.operatorId, r.action, r.objectId, r.orgId])).toEqual([
      [first.operatorId, 'admin.flags.set', 'check_burst', company.orgId],
      [first.operatorId, 'admin.flags.clear', 'check_burst', company.orgId],
    ]);
  });

  it('rotation: the old credential stops working, the new one works; a disabled operator is refused; both audited', async () => {
    const rotated = await rotateOperator(operators, second.operatorId, first.credential);
    expect((await call(base, '/api/admin/v1/health', asOperator(second.credential))).status).toBe(401);
    expect((await call(base, '/api/admin/v1/health', asOperator(rotated.credential))).status).toBe(200);
    await disableOperator(operators, second.operatorId, first.credential);
    const refused = await call(base, '/api/admin/v1/health', asOperator(rotated.credential));
    expect(refused.status).toBe(401);
    expect(refused.body.error?.code).toBe('unauthenticated');
    // The last enabled operator cannot be disabled.
    await expect(disableOperator(operators, first.operatorId, first.credential)).rejects.toBeInstanceOf(RegistryError);
    const tail = (await auditRows()).filter((r) => r.objectId === second.operatorId).map((r) => r.action);
    expect(tail).toEqual(['operator.issue', 'operator.rotate', 'operator.disable']);
  });
});

describe('without DATABASE_OPERATOR_URL', () => {
  it('an operator gets unavailable, everybody else not_found, and the routes of companies keep working', async () => {
    const answer = await call(baseWithout, '/api/admin/v1/health', asOperator(first.credential));
    expect(answer.status).toBe(503);
    expect(answer.body.error?.code).toBe('unavailable');
    expect((await call(baseWithout, '/api/admin/v1/health', { 'x-test-user': owner.userId })).status).toBe(404);
    expect((await call(baseWithout, '/api/v1/it/environments', { 'x-test-user': owner.userId, 'x-dozor-org': company.orgId })).status).toBe(200);
  });
});
