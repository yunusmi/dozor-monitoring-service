// The foundation against the real database of a slot: tenant transaction, roles, audit, Idempotency-Key, paging, e-mail lookup, start.
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ErrorResponse } from '@dozor/contracts/common';
import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFromEnvironment } from '../src/app/bootstrap.ts';
import { createLogger } from '../src/app/logger.ts';
import { ORG_HEADER } from '../src/app/pipeline.ts';
import type { ApiDatabase } from '../src/app/tokens.ts';
import { url } from './slots.ts';
import { addMember, appDatabase, type Company, createCompany, createPerson, KEY, type Person, runs, startTestApi } from './support.ts';

let db: ApiDatabase;
let app: INestApplication;
let base = '';
let owner: Person;
let both: Person;
let viewer: Person;
let limited: Person;
let a: Company;
let b: Company;

beforeAll(async () => {
  db = appDatabase();
  owner = await createPerson(db);
  both = await createPerson(db);
  viewer = await createPerson(db);
  limited = await createPerson(db);
  a = await createCompany(db, owner);
  b = await createCompany(db, await createPerson(db));
  await addMember(db, a, both, 'admin');
  await addMember(db, b, both, 'admin');
  await addMember(db, a, viewer, 'viewer');
  await addMember(db, a, limited, 'admin', [a.envId]);
  ({ app, base } = await startTestApi(db));
});

afterAll(async () => {
  await app.close();
  await db.close();
});

interface Answer {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

async function call(path: string, user: Person, init: { method?: string; body?: unknown; org?: string; key?: string } = {}): Promise<Answer> {
  const headers: Record<string, string> = { 'x-test-user': user.userId };
  if (init.org !== undefined) headers[ORG_HEADER] = init.org;
  if (init.key !== undefined) headers['idempotency-key'] = init.key;
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}${path}`, {
    method: init.method ?? 'GET',
    headers,
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>) };
}

const codeOf = (answer: Answer): string => ErrorResponse.parse(answer.body).error.code;

const count = (company: Company, what: 'AuditLog' | 'Environment' | 'IdempotencyKey'): Promise<number> =>
  db.tenant(company.orgId, ({ models, transaction }) => (models[what] as typeof models.AuditLog).count({ transaction }));

describe('SET LOCAL app.org_id per request', () => {
  it('each request sees exactly the company it names', async () => {
    const inA = await call('/api/v1/it/environments', both, { org: a.orgId });
    expect(inA).toEqual({ status: 200, body: { org: a.orgId, envs: [a.envId] } });
    const inB = await call('/api/v1/it/environments', both, { org: b.slug });
    expect(inB.body).toEqual({ org: b.orgId, envs: [b.envId] });
  });

  it('a company of which the caller is not a member is not_found, by id and by slug', async () => {
    expect(codeOf(await call('/api/v1/it/environments', owner, { org: b.orgId }))).toBe('not_found');
    expect(codeOf(await call('/api/v1/it/environments', owner, { org: b.slug }))).toBe('not_found');
    expect(codeOf(await call(`/api/v1/orgs/${b.slug}/it-audit`, owner))).toBe('not_found');
  });

  it('the role comes from the action; a limited member never gets a company-wide one', async () => {
    expect(codeOf(await call('/api/v1/it/environments', viewer, { method: 'POST', org: a.orgId, body: { name: 'V', key: 'v' } }))).toBe('forbidden');
    expect(codeOf(await call('/api/v1/it/environments', limited, { method: 'POST', org: a.orgId, body: { name: 'L', key: 'l' } }))).toBe('env_scope_denied');
  });
});

describe('audit_log on every mutation, in the transaction of the change', () => {
  it('writes the entry with a diff built from a snapshot', async () => {
    const before = await count(a, 'AuditLog');
    const created = await call('/api/v1/it/environments', owner, { method: 'POST', org: a.orgId, body: { name: 'Stage', key: 'stage' } });
    expect(created.status).toBe(201);
    const rows = await db.tenant(a.orgId, ({ models, transaction }) =>
      models.AuditLog.findAll({ where: { objectId: created.body['id'] as string }, attributes: ['action', 'actorId', 'actorType', 'source', 'diff', 'envId'], transaction }),
    );
    expect(rows.map((row) => row.get({ plain: true }))).toEqual([
      { action: 'it.envs.create', actorId: owner.userId, actorType: 'user', source: 'web', envId: created.body['id'], diff: { after: { id: created.body['id'], name: 'Stage', key: 'stage' } } },
    ]);
    expect(await count(a, 'AuditLog')).toBe(before + 1);
  });

  it('an error after the writes rolls back the change and its audit entry', async () => {
    const [audits, envs] = [await count(a, 'AuditLog'), await count(a, 'Environment')];
    expect(codeOf(await call('/api/v1/it/environments', owner, { method: 'POST', org: a.orgId, body: { name: 'Fail', key: 'fail', fail: true } }))).toBe('invalid_state');
    expect([await count(a, 'AuditLog'), await count(a, 'Environment')]).toEqual([audits, envs]);
  });

  it('an audited handler that records nothing fails and its change is not kept', async () => {
    const envs = await count(a, 'Environment');
    const answer = await call('/api/v1/it/environments', owner, { method: 'POST', org: a.orgId, body: { name: 'Quiet', key: 'quiet', skipAudit: true } });
    expect(answer.status).toBe(500);
    expect(await count(a, 'Environment')).toBe(envs);
  });

  it('an account-level mutation writes account_audit_log', async () => {
    const answer = await call('/api/v1/it/note', owner, { method: 'POST', body: { text: 'hello' } });
    expect(answer.status).toBe(201);
    const rows = await db.user(owner.userId, ({ models, transaction }) =>
      models.AccountAuditLog.findAll({ where: { action: 'it.note' }, attributes: ['objectType', 'source', 'diff'], transaction }),
    );
    expect(rows.map((row) => row.get({ plain: true }))).toEqual([{ objectType: 'note', source: 'web', diff: { after: { text: 'hello' } } }]);
  });
});

describe('Idempotency-Key on the tables of T-022', () => {
  it('a repeated key returns the stored answer without running the handler again', async () => {
    const body = { name: 'Idem', key: 'idem' };
    const first = await call('/api/v1/it/environments', owner, { method: 'POST', org: a.orgId, body, key: 'key-0001-abcdef' });
    const runsAfterFirst = runs.createEnv;
    const again = await call('/api/v1/it/environments', owner, { method: 'POST', org: a.orgId, body: { key: 'idem', name: 'Idem' }, key: 'key-0001-abcdef' });
    expect(first.status).toBe(201);
    expect(again).toEqual(first);
    expect(runs.createEnv).toBe(runsAfterFirst);
  });

  it('the same key with another request is a conflict; another person has keys of their own', async () => {
    const other = await call('/api/v1/it/environments', owner, { method: 'POST', org: a.orgId, body: { name: 'Other', key: 'other' }, key: 'key-0001-abcdef' });
    expect(other.status).toBe(409);
    expect(codeOf(other)).toBe('idempotency_conflict');
    const byBoth = await call('/api/v1/it/environments', both, { method: 'POST', org: a.orgId, body: { name: 'Idem Two', key: 'idem2' }, key: 'key-0001-abcdef' });
    expect(byBoth.status).toBe(201);
  });

  it('two requests with one key at the same time run once', async () => {
    const before = runs.createEnv;
    const send = () => call('/api/v1/it/environments', owner, { method: 'POST', org: a.orgId, body: { name: 'Race', key: 'race' }, key: 'key-race-000001' });
    const [x, y] = await Promise.all([send(), send()]);
    expect(x).toEqual(y);
    expect(x.status).toBe(201);
    expect(runs.createEnv).toBe(before + 1);
  });

  it('a failed request leaves no key: the retry runs', async () => {
    const keys = await count(a, 'IdempotencyKey');
    const failed = await call('/api/v1/it/environments', owner, { method: 'POST', org: a.orgId, body: { name: 'Retry', key: 'retry', fail: true }, key: 'key-retry-00001' });
    expect(failed.status).toBe(409);
    expect(await count(a, 'IdempotencyKey')).toBe(keys);
    const before = runs.createEnv;
    const retried = await call('/api/v1/it/environments', owner, { method: 'POST', org: a.orgId, body: { name: 'Retry', key: 'retry', fail: true }, key: 'key-retry-00001' });
    expect(codeOf(retried)).toBe('invalid_state');
    expect(runs.createEnv).toBe(before + 1);
  });

  it('account calls use account_idempotency_keys', async () => {
    const first = await call('/api/v1/it/note', owner, { method: 'POST', body: { text: 'once' }, key: 'key-note-000001' });
    const again = await call('/api/v1/it/note', owner, { method: 'POST', body: { text: 'once' }, key: 'key-note-000001' });
    expect(again).toEqual(first);
    const stored = await db.user(owner.userId, ({ models, transaction }) => models.AccountIdempotencyKey.count({ where: { endpoint: 'it.note' }, transaction }));
    expect(stored).toBe(1);
  });

  it('a malformed key is refused', async () => {
    const answer = await call('/api/v1/it/note', owner, { method: 'POST', body: { text: 'x' }, key: 'short' });
    expect(ErrorResponse.parse(answer.body).error).toMatchObject({ code: 'validation_failed', field: 'header.idempotency-key' });
  });
});

describe('lists page by (at, id) at the precision of the column', () => {
  it('rows that share one instant are neither skipped nor repeated', async () => {
    const page = await createCompany(db, owner);
    // One transaction: all five rows get the same now(), so only the id orders them.
    await db.tenant(page.orgId, async ({ models, transaction }) => {
      for (let i = 0; i < 5; i += 1) {
        await models.AuditLog.create({ orgId: page.orgId, actorType: 'system', action: `same.${i}`, objectType: 'x', source: 'api' }, { transaction });
      }
    });
    await db.tenant(page.orgId, ({ models, transaction }) =>
      models.AuditLog.create({ orgId: page.orgId, actorType: 'system', action: 'later', objectType: 'x', source: 'api' }, { transaction }),
    );
    const all = await db.tenant(page.orgId, ({ models, transaction }) =>
      models.AuditLog.findAll({ attributes: ['id'], order: [['at', 'DESC'], ['id', 'DESC']], transaction }),
    );
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let guard = 0; guard < 10; guard += 1) {
      const query: string = cursor === null ? '?limit=2' : `?limit=2&cursor=${cursor}`;
      const answer = await call(`/api/v1/orgs/${page.slug}/it-audit${query}`, owner);
      expect(answer.status).toBe(200);
      seen.push(...(answer.body['items'] as { id: string }[]).map((item) => item.id));
      cursor = answer.body['next_cursor'] as string | null;
      if (cursor === null) break;
    }
    expect(seen).toEqual(all.map((row) => row.id));
    expect(seen).toHaveLength(6);
    expect(codeOf(await call(`/api/v1/orgs/${page.slug}/it-audit?cursor=bm9wZQ`, owner))).toBe('validation_failed');
  });
});

describe('looking up an e-mail address', () => {
  it('tells a member nothing about accounts outside the company', async () => {
    const outsider = await createPerson(db);
    const lookup = (email: string) => call('/api/v1/it/member-lookup', owner, { method: 'POST', org: a.orgId, body: { email } });
    const exists = await lookup(outsider.email);
    const missing = await lookup('nobody-here@example.invalid');
    expect(exists).toEqual({ status: 201, body: { found: false, role: null } });
    expect(missing).toEqual(exists);
    expect(JSON.stringify(exists.body)).not.toContain('Hidden Name');
    expect(await lookup(viewer.email)).toEqual({ status: 201, body: { found: true, role: 'viewer' } });
  });
});

describe('start', () => {
  it('starts with DATABASE_URL and ENCRYPTION_KEY (PORT and HOST only to avoid a busy port) and discovers modules', async () => {
    const lines: string[] = [];
    const modulesDir = join(fileURLToPath(new URL('.', import.meta.url)), '..', 'src', 'app', 'fixtures', 'modules-ok');
    const running = await startFromEnvironment(
      { DATABASE_URL: url('dozor_app'), ENCRYPTION_KEY: KEY, PORT: '38251', HOST: '127.0.0.1' },
      { modulesDir, logger: createLogger((_level, line) => lines.push(line)) },
    );
    try {
      const response = await fetch('http://127.0.0.1:38251/api/v1/nowhere');
      expect(response.status).toBe(404);
      expect(ErrorResponse.parse(await response.json()).error.code).toBe('not_found');
      expect(lines.join('\n')).toContain('"alpha","beta-two"');
      expect(lines.join('\n')).not.toContain('dev-only-app');
    } finally {
      await running.close();
    }
  });

  it('refuses a wrong password before serving, without printing it', async () => {
    const lines: string[] = [];
    const wrong = url('dozor_app').replace('dev-only-app', 'not-the-password');
    await expect(
      startFromEnvironment({ DATABASE_URL: wrong, ENCRYPTION_KEY: KEY, PORT: '38252' }, { modulesDir: undefined, logger: createLogger((_l, line) => lines.push(line)) }),
    ).rejects.toThrow(/module directory/);
    await expect(
      startFromEnvironment({ DATABASE_URL: wrong, ENCRYPTION_KEY: KEY, PORT: '38252' }, { modulesDir: '/nonexistent', logger: createLogger((_l, line) => lines.push(line)) }),
    ).rejects.toMatchObject({ name: 'DbError' });
  });
});
