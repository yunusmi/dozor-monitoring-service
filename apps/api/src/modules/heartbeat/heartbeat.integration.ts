// The heartbeat receiver against the real database of a slot: the four signals, one answer for everything that is not a working token,
// the limits (by token and by address), the bound on the body, the due time the sweep reads, row-level isolation, and logs without tokens.
import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { encrypt } from '@dozor/crypto/envelope';
import { parseKeyring } from '@dozor/crypto/keyring';
import { Secret } from '@dozor/crypto/redact';
import { issueToken, parseToken } from '@dozor/crypto/tokens';
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appDatabase, type Company, createCompany, createPerson, KEY } from '../../../test/support.ts';
import { createApi } from '../../app/bootstrap.ts';
import type { ApiDatabase } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import { unknownToken } from './authenticator.ts';
import { DEFAULT_RULES, type HeartbeatRules } from './limits.ts';
import { heartbeatModule } from './module.ts';
import { recordSignal } from './signals.ts';

const ROOMY: HeartbeatRules = { address: { limit: 10_000, windowMs: 60_000 }, token: { limit: 10_000, windowMs: 60_000 } };
const CONFIG = { cron: '*/5 * * * *', tz: 'UTC', grace_min: 5 };

interface Running {
  readonly app: INestApplication;
  readonly base: string;
  readonly logs: string[];
}

let db: ApiDatabase;
let a: Company;
let b: Company;
const running: Running[] = [];

async function start(rules: HeartbeatRules, database: ApiDatabase = db): Promise<Running> {
  const logs: string[] = [];
  const app = await createApi({ database, keyring: parseKeyring(KEY), logger: createLogger((_level, line) => logs.push(line)), modules: [heartbeatModule(rules)] });
  await app.listen(0, '127.0.0.1');
  const server = { app, base: (await app.getUrl()).replace('[::1]', '127.0.0.1'), logs };
  running.push(server);
  return server;
}

interface Job {
  readonly orgId: string;
  readonly checkId: string;
  readonly token: string;
}

async function newJob(company: Company): Promise<Job> {
  const issued = issueToken('heartbeat');
  const checkId = uuidv7();
  await db.tenant(company.orgId, async ({ models, transaction, orgId }) => {
    const service = await models.Service.create({ orgId, name: `cron-${randomBytes(4).toString('hex')}`, type: 'cron' }, { transaction });
    const heartbeatTokenEnc = encrypt(parseKeyring(KEY), { purpose: 'heartbeat-token', orgId, checkId }, new Secret(issued.token.expose()));
    await models.Check.create(
      { orgId, id: checkId, serviceId: service.id, kind: 'heartbeat', config: CONFIG, runFrom: [], heartbeatTokenHash: issued.hash, heartbeatTokenEnc },
      { transaction },
    );
  });
  return { orgId: company.orgId, checkId, token: issued.token.expose() };
}

const runsOf = (job: Job): Promise<string[]> =>
  db.tenant(job.orgId, async ({ query }) => (await query('SELECT event FROM heartbeat_runs WHERE check_id = $1 ORDER BY at, id', [job.checkId])).map((row) => String(row['event'])));

interface Answer {
  readonly status: number;
  readonly body: string;
  readonly retryAfter: string | null;
}

async function post(server: Running, path: string, init: { body?: string; contentType?: string; method?: string } = {}): Promise<Answer> {
  const response = await fetch(`${server.base}/api/v1/heartbeat/${path}`, {
    method: init.method ?? 'POST',
    ...(init.body === undefined ? {} : { body: init.body, headers: { 'content-type': init.contentType ?? 'application/json' } }),
  });
  return { status: response.status, body: await response.text(), retryAfter: response.headers.get('retry-after') };
}

beforeAll(async () => {
  db = appDatabase();
  const owner = await createPerson(db);
  a = await createCompany(db, owner);
  b = await createCompany(db, owner);
});

afterAll(async () => {
  for (const server of running) await server.app.close();
  await db.close();
});

describe('heartbeat signals', () => {
  it('ping, start, finish and fail are answered {ok:true} and recorded for the check, with the time of the database', async () => {
    const server = await start(ROOMY);
    const job = await newJob(a);
    for (const [suffix, event] of [['', 'ping'], ['/start', 'start'], ['/finish', 'finish'], ['/fail', 'fail']] as const) {
      const answer = await post(server, `${job.token}${suffix}`);
      expect(answer, event).toMatchObject({ status: 200, body: '{"ok":true}' });
    }
    expect(await runsOf(job)).toEqual(['ping', 'start', 'finish', 'fail']);
    const [row] = await db.tenant(job.orgId, ({ query }) => query('SELECT org_id, at <= now() AS past FROM heartbeat_runs WHERE check_id = $1 LIMIT 1', [job.checkId]));
    expect(row).toMatchObject({ org_id: job.orgId, past: true });
  });

  it('twenty signals at once are all recorded', async () => {
    const server = await start(ROOMY);
    const job = await newJob(a);
    const answers = await Promise.all(Array.from({ length: 20 }, () => post(server, job.token)));
    expect(answers.map((answer) => answer.status)).toEqual(Array<number>(20).fill(200));
    expect(await runsOf(job)).toHaveLength(20);
  });

  it('a token of one company writes nothing of another; the rows of a company are invisible to the other', async () => {
    const server = await start(ROOMY);
    const jobA = await newJob(a);
    const jobB = await newJob(b);
    await post(server, jobA.token);
    await post(server, jobB.token);
    await post(server, jobB.token);
    expect(await runsOf(jobA)).toEqual(['ping']);
    expect(await runsOf(jobB)).toEqual(['ping', 'ping']);
    expect(await db.tenant(b.orgId, async ({ query }) => (await query('SELECT 1 AS one FROM heartbeat_runs WHERE check_id = $1', [jobA.checkId])).length)).toBe(0);
  });

  it('a signal that can change the verdict makes the check due now; /start and a check already due are left alone', async () => {
    const server = await start(ROOMY);
    const job = await newJob(a);
    const dueOf = async (): Promise<number> =>
      db.tenant(job.orgId, async ({ query }) => Number((await query('SELECT extract(epoch FROM due_at - now()) AS ahead FROM check_due WHERE check_id = $1', [job.checkId]))[0]?.['ahead']));
    const setDue = (seconds: number): Promise<unknown> =>
      db.tenant(job.orgId, ({ query, orgId }) =>
        query('INSERT INTO check_due (org_id, check_id, due_at) VALUES ($1, $2, now() + make_interval(secs => $3)) ON CONFLICT (org_id, check_id) DO UPDATE SET due_at = EXCLUDED.due_at', [orgId, job.checkId, seconds]),
      );
    await setDue(3600);
    await post(server, `${job.token}/start`);
    expect(await dueOf()).toBeGreaterThan(3500);
    for (const suffix of ['', '/finish', '/fail']) {
      await setDue(3600);
      await post(server, `${job.token}${suffix}`);
      expect(await dueOf(), suffix).toBeLessThanOrEqual(0);
    }
    await setDue(-120);
    await post(server, job.token);
    expect(await dueOf()).toBeLessThan(-100);
    // a check the sweep has not seeded yet: the signal is still recorded
    const unseeded = await newJob(a);
    expect((await post(server, unseeded.token)).status).toBe(200);
  });
});

describe('who is not a working token', () => {
  it('malformed, unknown, of another kind, wrong checksum, deleted and replaced tokens get the same answer and write nothing', async () => {
    const server = await start(ROOMY);
    const job = await newJob(a);
    const gone = await newJob(a);
    const replaced = await newJob(a);
    await db.tenant(gone.orgId, ({ query }) => query('DELETE FROM checks WHERE id = $1', [gone.checkId]));
    await db.tenant(replaced.orgId, ({ query }) => query('UPDATE checks SET heartbeat_token_hash = $1 WHERE id = $2', [issueToken('heartbeat').hash, replaced.checkId]));
    const flipped = `${job.token.slice(0, -1)}${job.token.endsWith('A') ? 'B' : 'A'}`;
    const candidates = [
      'x',
      '%00',
      'a'.repeat(300),
      issueToken('heartbeat').token.expose(),
      issueToken('ci').token.expose(),
      flipped,
      gone.token,
      replaced.token,
    ];
    const answers: Answer[] = [];
    for (const candidate of candidates) answers.push(await post(server, candidate), await post(server, `${candidate}/fail`));
    for (const answer of answers) expect(answer).toMatchObject({ status: 404, body: JSON.stringify({ error: { code: 'not_found', message: unknownToken().message } }) });
    expect(await runsOf(job)).toEqual([]);
    expect(await runsOf(replaced)).toEqual([]);
  });

  it('only POST is a signal', async () => {
    const server = await start(ROOMY);
    const job = await newJob(a);
    expect((await post(server, job.token, { method: 'GET' })).status).toBe(404);
    expect(await runsOf(job)).toEqual([]);
  });

  it('a token replaced after the guard read it is refused in the transaction of the request, with nothing written', async () => {
    const job = await newJob(a);
    const other = issueToken('heartbeat');
    const refused = await db
      .tenant(job.orgId, (scope) => recordSignal(scope, job.checkId, other.token.expose(), 'ping', Date.now()))
      .then(() => 'recorded', (error: unknown) => (error instanceof Error ? error.message : 'other'));
    expect(refused).toBe(unknownToken().message);
    await expect(db.tenant(job.orgId, (scope) => recordSignal(scope, uuidv7(), job.token, 'ping', Date.now()))).rejects.toThrow(unknownToken().message);
    expect(await runsOf(job)).toEqual([]);
  });
});

describe('bounds', () => {
  it('a body over the limit is refused before anything is written', async () => {
    const server = await start(ROOMY);
    const job = await newJob(a);
    const answer = await post(server, job.token, { body: JSON.stringify({ log: 'x'.repeat(2_000_000) }) });
    expect(answer.status).toBe(413);
    expect(await runsOf(job)).toEqual([]);
    // the contract has no body: a small one with content is a validation error, `{}` and none are fine
    expect((await post(server, job.token, { body: '{"log":"started"}' })).status).toBe(400);
    expect((await post(server, job.token, { body: '{}' })).status).toBe(200);
    expect((await post(server, job.token)).status).toBe(200);
    expect(await runsOf(job)).toEqual(['ping', 'ping']);
  });

  it('by token: over the window the answer is 429 with Retry-After, nothing is queued or written, another token is not affected', async () => {
    const server = await start({ ...ROOMY, token: { limit: 3, windowMs: 60_000 } });
    const job = await newJob(a);
    const other = await newJob(a);
    const answers: Answer[] = [];
    for (let i = 0; i < 5; i += 1) answers.push(await post(server, job.token));
    expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200, 429, 429]);
    expect(Number(answers[3]?.retryAfter)).toBeGreaterThanOrEqual(1);
    expect(JSON.parse(answers[3]?.body ?? '{}')).toMatchObject({ error: { code: 'rate_limited' } });
    expect(await runsOf(job)).toHaveLength(3);
    expect((await post(server, other.token)).status).toBe(200);
  });

  it('by address: unknown tokens count too, and the refusal comes before the lookup', async () => {
    const server = await start({ ...ROOMY, address: { limit: 4, windowMs: 60_000 } });
    const job = await newJob(a);
    const statuses: number[] = [];
    for (let i = 0; i < 6; i += 1) statuses.push((await post(server, i % 2 === 0 ? issueToken('heartbeat').token.expose() : job.token)).status);
    expect(statuses).toEqual([404, 200, 404, 200, 429, 429]);
    const refused = await post(server, job.token);
    expect(refused.retryAfter).not.toBeNull();
    expect(await runsOf(job)).toHaveLength(2);
  });

  it('the defaults are well above a job that signals a few times per run', () => {
    expect(DEFAULT_RULES.token.limit).toBeGreaterThanOrEqual(60);
    expect(DEFAULT_RULES.address.limit).toBeGreaterThan(DEFAULT_RULES.token.limit);
  });
});

describe('logs', () => {
  it('a failure of the server (a lookup that throws with the token in its message) is logged without the token or its hash', async () => {
    const job = await newJob(a);
    const hash = issueToken('heartbeat');
    const real = parseToken(job.token, 'heartbeat')?.hash ?? Buffer.alloc(0);
    const broken: ApiDatabase = {
      ...db,
      lookup: () => Promise.reject(new Error(`lookup failed for ${job.token}`)),
    };
    const server = await start(ROOMY, broken);
    const answer = await post(server, job.token);
    expect(answer.status).toBe(500);
    expect(answer.body).not.toContain(job.token);
    // the failure IS logged (so the test can fail), and says nothing of the secret
    expect(server.logs.length).toBeGreaterThan(0);
    const text = server.logs.join('\n');
    expect(text).toContain('request.failed');
    // the token is redacted by the logger; the code itself never writes the hash of the token (nor the hash of another one)
    expect(real.length).toBe(32);
    for (const secret of [job.token, job.token.slice(6, 30), real.toString('hex'), real.toString('base64'), hash.hash.toString('hex')]) expect(text).not.toContain(secret);
  });

  it('a signal over the token limit (429) and one with a wrong checksum (404) log nothing of the token', async () => {
    const server = await start({ ...ROOMY, token: { limit: 1, windowMs: 60_000 } });
    const job = await newJob(a);
    // the last character changed to another one, so the checksum is wrong (never the same token by chance)
    const wrong = `${job.token.slice(0, -1)}${job.token.endsWith('0') ? '1' : '0'}`;
    const statuses = [(await post(server, job.token)).status, (await post(server, job.token)).status, (await post(server, wrong)).status];
    expect(statuses).toEqual([200, 429, 404]);
    expect(server.logs.join('\n')).not.toContain(job.token.slice(6, 30));
  });
});

describe('row locks (backend.md)', () => {
  const pending = <T>(promise: Promise<T>): Promise<'pending' | 'done'> => Promise.race([promise.then(() => 'done' as const, () => 'done' as const), new Promise<'pending'>((resolve) => setTimeout(() => resolve('pending'), 500))]);
  const outcome = (promise: Promise<unknown>): Promise<string> => promise.then(() => 'recorded', (error: unknown) => (error instanceof Error ? error.message : 'other'));

  it('the company row is locked FOR KEY SHARE before the check is read: a signal waiting for a company lock holds no lock on the check', async () => {
    const job = await newJob(a);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked: () => void = () => undefined;
    const lockedOrg = new Promise<void>((resolve) => (locked = resolve));
    // a writer that decides on the whole company (FOR UPDATE conflicts with KEY SHARE)
    const holder = db.tenant(job.orgId, async ({ models, transaction, orgId }) => {
      await models.Org.findOne({ where: { id: orgId }, attributes: ['id'], transaction, lock: transaction.LOCK.UPDATE });
      locked();
      await held;
    });
    await lockedOrg;
    const signal = outcome(db.tenant(job.orgId, (scope) => recordSignal(scope, job.checkId, job.token, 'ping', Date.now())));
    expect(await pending(signal)).toBe('pending');
    // the check can be deleted meanwhile: the waiting signal has not locked it. The deletion is awaited to its end, while the company
    // is still held: had the signal locked the check (the order check-first), the deletion would wait for it, the signal for the
    // company and the company for `release` below, and the scope would be cancelled after its 5 s, failing the test (no race on load).
    await db.tenant(job.orgId, { timeoutMs: 5000 }, ({ query }) => query('DELETE FROM checks WHERE id = $1', [job.checkId]));
    expect(await pending(signal)).toBe('pending');
    release();
    await holder;
    // the check is gone: the one answer, never a foreign-key error or a deadlock
    expect(await signal).toBe(unknownToken().message);
    expect(await runsOf(job)).toEqual([]);
  });

  it('the check row is locked FOR KEY SHARE: a deletion that commits meanwhile makes the signal refused, never a foreign-key error', async () => {
    const job = await newJob(a);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked: () => void = () => undefined;
    const deletedRow = new Promise<void>((resolve) => (locked = resolve));
    const deleter = db.tenant(job.orgId, async ({ query }) => {
      await query('DELETE FROM checks WHERE id = $1', [job.checkId]);
      locked();
      await held;
    });
    await deletedRow;
    const signal = outcome(db.tenant(job.orgId, (scope) => recordSignal(scope, job.checkId, job.token, 'ping', Date.now())));
    // A plain read would still see the row (the deletion is not committed yet) and go on to the insert, whose foreign-key check then
    // waits for the deletion and fails with a foreign-key error once it commits. With FOR KEY SHARE the read itself waits for the
    // deletion and, after the commit, finds no row: the one not_found answer, nothing inserted.
    expect(await pending(signal)).toBe('pending');
    release();
    await deleter;
    expect(await signal).toBe(unknownToken().message);
  });
});
