// S1 (T-350): the summary of GET /environments over HTTP against the real database of a slot (test/vitest.integration.config.ts).
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Injectable, type INestApplication, Module } from '@nestjs/common';
import { EnvironmentListItem } from '@dozor/contracts/environments';
import { parseKeyring } from '@dozor/crypto/keyring';
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addMember, appDatabase, type Company, createCompany, createPerson, KEY, type Person } from '../../../test/support.ts';
import { createApi } from '../../app/bootstrap.ts';
import type { ApiDatabase, AuthRequest, Authenticator, Principal } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import { apiModule as tokens } from '../tokens/module.ts';
import { apiModule as ws } from '../ws/module.ts';
import { apiModule as services } from './module.ts';

const USER_HEADER = 'x-test-user';

@Injectable()
class HeaderAuthenticator implements Authenticator {
  readonly kind = 'session' as const;
  authenticate(request: AuthRequest): Promise<Principal | null> {
    const user = request.headers[USER_HEADER];
    if (typeof user !== 'string') return Promise.resolve(null);
    return Promise.resolve({ kind: 'user', userId: user, via: 'session', sessionId: null, source: 'web' });
  }
}

@Module({ providers: [HeaderAuthenticator], exports: [HeaderAuthenticator] })
class AuthModule {}

interface Answer {
  readonly status: number;
  readonly body: unknown;
}

type Summary = { services: number; checks: number; open_incidents: number };
type Row = { id: string; key: string; summary: Summary };

let db: ApiDatabase;
let app: INestApplication;
let base: string;
let owner: Person;
let viewer: Person;
let limited: Person;
let a: Company;
let b: Company;

async function call(path: string, options: { method?: string; body?: unknown; user?: Person; org?: Company } = {}): Promise<Answer> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = { 'x-dozor-org': (options.org ?? a).slug, [USER_HEADER]: (options.user ?? owner).userId };
  if (method === 'POST') headers['idempotency-key'] = randomUUID();
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}/api/v1${path}`, { method, headers, ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }) });
  const text = await response.text();
  return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as unknown) };
}

async function list(user: Person = owner, org: Company = a): Promise<Row[]> {
  const answer = await call('/environments', { user, org });
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  // every row matches the contract of the list, the summary included
  const rows = answer.body as unknown[];
  for (const row of rows) expect(EnvironmentListItem.safeParse(row).success, JSON.stringify(row)).toBe(true);
  return rows as Row[];
}

const summaryOf = async (env: string): Promise<Summary | undefined> => (await list()).find((e) => e.id === env)?.summary;

async function newEnv(key: string, org: Company = a): Promise<string> {
  const answer = await call('/environments', { method: 'POST', org, body: { name: key.toUpperCase(), key } });
  expect(answer.status, JSON.stringify(answer.body)).toBe(201);
  return (answer.body as { id: string }).id;
}

async function newService(name: string, envs: { env_id: string; base_url: string | null; enabled: boolean }[], org: Company = a): Promise<string> {
  const answer = await call('/services', { method: 'POST', org, body: { name, type: 'http', envs } });
  expect(answer.status, JSON.stringify(answer.body)).toBe(201);
  return (answer.body as { id: string }).id;
}

const newCheck = (company: Company, serviceId: string, envIds: string[] | null): Promise<string> =>
  db.tenant(company.orgId, async ({ models, transaction, orgId }) =>
    (await models.Check.create({ orgId, serviceId, kind: 'http', config: {}, runFrom: ['fra'], ...(envIds === null ? {} : { envIds }) }, { transaction })).id,
  );

async function openIncident(company: Company, envId: string, serviceId: string, checkId: string, number: number): Promise<string> {
  const id = uuidv7();
  await db.tenant(company.orgId, ({ query, orgId }) =>
    query(
      `INSERT INTO public.incidents (org_id, id, number, kind, env_id, root_check_id, root_service_id, severity, title, started_at, escalation_policy_snapshot)
       VALUES ($1, $2, $3, 'check', $4, $5, $6, 'warning', 'down', $7, '{}'::jsonb)`,
      [orgId, id, number, envId, checkId, serviceId, new Date()],
    ),
  );
  return id;
}

/** An agent that went offline (agent_id has no foreign key: an incident outlives its agent). */
async function agentIncident(company: Company, envId: string, number: number): Promise<void> {
  await db.tenant(company.orgId, ({ query, orgId }) =>
    query(
      `INSERT INTO public.incidents (org_id, id, number, kind, env_id, agent_id, severity, title, started_at, escalation_policy_snapshot)
       VALUES ($1, $2, $3, 'agent_offline', $4, $5, 'critical', 'agent offline', $6, '{}'::jsonb)`,
      [orgId, uuidv7(), number, envId, uuidv7(), new Date()],
    ),
  );
}

beforeAll(async () => {
  db = appDatabase();
  owner = await createPerson(db);
  viewer = await createPerson(db);
  limited = await createPerson(db);
  a = await createCompany(db, owner);
  b = await createCompany(db, owner);
  await addMember(db, a, viewer, 'viewer');
  await addMember(db, a, limited, 'viewer', [a.envId]);
  // example.com is confirmed: a restore that brings checks back to its hosts is not under the limits of unconfirmed domains (Q-06, T-213).
  await db.tenant(a.orgId, ({ models, transaction, orgId }) => models.DomainVerification.create({ orgId, domain: 'example.com', method: 'dns', challenge: 'c'.repeat(43), verifiedAt: new Date() }, { transaction }));
  app = await createApi({
    database: db,
    keyring: parseKeyring(KEY),
    logger: createLogger(() => undefined),
    modules: [services, tokens, ws, { name: 'auth', module: AuthModule, authenticators: [HeaderAuthenticator] }],
  });
  await app.listen(0, '127.0.0.1');
  base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
});

afterAll(async () => {
  await app.close();
  await db.close();
});

describe('GET /environments: the summary of each environment (S1, T-350)', () => {
  it('services, checks and open incidents; switched off and grouped count, resolved, other environments and other companies do not', async () => {
    const sum = await newEnv('sum');
    const other = await newEnv('sum-other');
    expect(await summaryOf(sum)).toEqual({ services: 0, checks: 0, open_incidents: 0 });

    const s1 = await newService('sum-a', [{ env_id: sum, base_url: 'https://sum-a.example.com', enabled: true }, { env_id: other, base_url: 'https://sum-a2.example.com', enabled: true }]);
    // switched off in `sum`: it still lives there, and so do its checks
    const s2 = await newService('sum-b', [{ env_id: sum, base_url: 'https://sum-b.example.com', enabled: false }]);
    await newService('sum-c', [{ env_id: other, base_url: 'https://sum-c.example.com', enabled: true }]);
    const everywhere = await newCheck(a, s1, null); // every environment of s1: sum and other
    await newCheck(a, s1, [other]); // only other
    const offCheck = await newCheck(a, s2, null); // sum (s2 lives only there)
    const onlySum = await newCheck(a, s1, [sum]); // only sum
    // one open incident per check and environment (one_open_per_check): a root check each
    const open = await openIncident(a, sum, s1, everywhere, 950);
    const grouped = await openIncident(a, sum, s1, onlySum, 951);
    const resolved = await openIncident(a, sum, s2, offCheck, 952);
    await openIncident(a, other, s1, everywhere, 953);
    // an agent offline and an acknowledged incident are open too
    await agentIncident(a, sum, 954);
    const acked = await openIncident(a, sum, s1, (await newCheck(a, s1, [sum])), 955);
    await db.tenant(a.orgId, async ({ query, orgId }) => {
      await query(`UPDATE public.incidents SET status = 'acknowledged', acked_at = now(), acked_by = $3 WHERE org_id = $1 AND id = $2`, [orgId, acked, owner.userId]);
      await query(`UPDATE public.incidents SET grouped_into = $2 WHERE org_id = $1 AND id = $3`, [orgId, open, grouped]);
      await query(`UPDATE public.incidents SET status = 'resolved', resolved_at = now() WHERE org_id = $1 AND id = $2`, [orgId, resolved]);
    });
    // the same names in another company change nothing here
    const bEnv = await newEnv('sum', b);
    const bSvc = await newService('sum-a', [{ env_id: bEnv, base_url: 'https://b-sum.example.com', enabled: true }], b);
    await openIncident(b, bEnv, bSvc, await newCheck(b, bSvc, null), 960);

    const rows = await list();
    expect(rows.find((e) => e.id === sum)?.summary).toEqual({ services: 2, checks: 4, open_incidents: 4 });
    expect(rows.find((e) => e.id === other)?.summary).toEqual({ services: 2, checks: 2, open_incidents: 1 });
    expect(rows.find((e) => e.id === a.envId)?.summary).toEqual({ services: 0, checks: 0, open_incidents: 0 });
    expect((await list(owner, b)).find((e) => e.id === bEnv)?.summary).toEqual({ services: 1, checks: 1, open_incidents: 1 });
    // a viewer of every environment reads the same; a member limited to some environments is refused the list as before (Q-51)
    expect((await list(viewer)).find((e) => e.id === sum)?.summary).toEqual({ services: 2, checks: 4, open_incidents: 4 });
    const refused = await call('/environments', { user: limited });
    expect((refused.body as { error?: { code: string } }).error?.code).toBe('env_scope_denied');

    // archived: out of the list, so no summary (its incidents were resolved by the archive); a restore brings it back counted again
    expect((await call(`/environments/${other}`, { method: 'DELETE' })).status).toBe(204);
    const without = await list();
    expect(without.map((e) => e.id)).not.toContain(other);
    expect(without.find((e) => e.id === sum)?.summary).toEqual({ services: 2, checks: 4, open_incidents: 4 });
    expect((await call(`/environments/${other}/restore`, { method: 'POST' })).status).toBe(200);
    expect(await summaryOf(other)).toEqual({ services: 2, checks: 2, open_incidents: 0 });
  });
});
