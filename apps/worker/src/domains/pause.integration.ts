// T-353 against the slot database (DOZOR_IT_SLOT): a release of the sweep pauses the cloud checks over the limits of unconfirmed domains
// (audited by system), the scheduler then publishes no job of them (and again when they are resumed), two workers at once release and
// pause once, a settle that comes again changes nothing, and a save of a check holding the company row is waited for. DNS goes through
// DomainProofProbe with a fake transport: no network. Ticks see only the companies of this file.
import { randomUUID } from 'node:crypto';
import type { Dialer, DnsTransport } from '@dozor/checkers/cloud';
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { OutgoingMessage } from '../amqp/broker.ts';
import { type App, appDatabase, createCompany, dueOf, removeAllChecks, type System, systemDatabase, testClock } from '../integration/support.ts';
import { decodeJob } from '../jobs/job.ts';
import { silentLogger } from '../logger.ts';
import { Scheduler } from '../schedule/scheduler.ts';
import { CLOUD_PAUSED_ACTION, PAUSE_DONE_ACTION, pendingMark } from './pause.ts';
import { DomainProofProbe, TXT_PREFIX } from './probe.ts';
import { AUDIT_SOURCE, AUDIT_SQL, ReverifySweep, type ReverifySweepOptions } from './sweep.ts';

const H = 60 * 60 * 1000;
const PARAMS = { intervalMs: H, graceMs: 2 * H };

let app: App;
let system: System;

const answers = new Map<string, readonly string[] | string>();
const dns: DnsTransport = {
  query: (query) => {
    const answer = answers.get(query.name) ?? 'ESERVFAIL';
    if (typeof answer === 'string') return Promise.reject(Object.assign(new Error('dns'), { code: answer }));
    return Promise.resolve(answer);
  },
};
const dialer: Dialer = { dial: () => Promise.reject(Object.assign(new Error('no network in tests'), { code: 'ECONNREFUSED' })) };
const probe = new DomainProofProbe({ timeoutMs: 2_000, denyCidrs: [], dns, dialer, trust: { kind: 'system' } });

let now = Date.now();
const mine: string[] = [];
const sweep = (overrides: Partial<ReverifySweepOptions> = {}): ReverifySweep =>
  new ReverifySweep({
    system,
    app,
    logger: silentLogger,
    probe,
    params: PARAMS,
    clock: () => now,
    looksPerTick: 10_000,
    companiesPerTick: 10_000,
    looksPerCompany: 100,
    companies: (after, limit) => Promise.resolve([...mine].sort().filter((id) => after === null || id > after).slice(0, limit)),
    ...overrides,
  });

interface Company {
  readonly orgId: string;
  readonly envId: string;
  readonly serviceId: string;
}

async function company(): Promise<Company> {
  const c = { orgId: uuidv7(), envId: uuidv7(), serviceId: uuidv7() };
  await app.tenant(c.orgId, async ({ query }) => {
    await query('INSERT INTO orgs (id, name, slug, region, timezone) VALUES ($1, $2, $3, $4, $5)', [c.orgId, 'Pause IT', `it-${randomUUID().slice(0, 8)}`, 'eu', 'Europe/Berlin']);
    await query(`INSERT INTO environments (org_id, id, name, key, oncall_enabled) VALUES ($1, $2, 'Production', 'production', true)`, [c.orgId, c.envId]);
    await query(`INSERT INTO services (org_id, id, name, type) VALUES ($1, $2, 'db', 'http')`, [c.orgId, c.serviceId]);
    await query('INSERT INTO service_envs (org_id, service_id, env_id, base_url, enabled) VALUES ($1, $2, $3, NULL, true)', [c.orgId, c.serviceId, c.envId]);
  });
  mine.push(c.orgId);
  return c;
}

/** A confirmed DNS row of the company, confirmed a day before the clock. */
async function confirmedRow(c: Company, domain: string): Promise<string> {
  const id = uuidv7();
  await app.tenant(c.orgId, ({ query }) =>
    query(`INSERT INTO domain_verifications (org_id, id, domain, method, challenge, verified_at) VALUES ($1, $2, $3, 'dns', $4, $5)`, [c.orgId, id, domain, 'a'.repeat(43), new Date(now - 24 * H)]),
  );
  return id;
}

/** Cloud TCP checks of the company, oldest first. */
async function checks(c: Company, entries: readonly { host: string; interval: number; runFrom?: readonly string[] }[]): Promise<string[]> {
  const ids: string[] = [];
  await app.tenant(c.orgId, async ({ query }) => {
    for (const entry of entries) {
      const id = uuidv7();
      await query('INSERT INTO checks (org_id, id, service_id, kind, config, interval_s, run_from) VALUES ($1, $2, $3, $4, $5, $6, $7)', [
        c.orgId,
        id,
        c.serviceId,
        'tcp',
        JSON.stringify({ host: entry.host, port: 443 }),
        entry.interval,
        entry.runFrom ?? ['fra'],
      ]);
      ids.push(id);
    }
  });
  return ids;
}

const pausesOf = (c: Company, ids: readonly string[]): Promise<(string | null)[]> =>
  app.tenant(c.orgId, async ({ query }) => {
    const rows = await query('SELECT id, cloud_paused_reason FROM checks WHERE org_id = $1 AND id = ANY ($2::uuid[])', [c.orgId, [...ids]]);
    const byId = new Map(rows.map((row) => [String(row['id']), row['cloud_paused_reason']]));
    return ids.map((id) => {
      const reason = byId.get(id);
      return typeof reason === 'string' ? reason : null;
    });
  });

const pauseEntries = (c: Company, id: string): Promise<string[]> =>
  app.tenant(c.orgId, async ({ query }) =>
    (await query('SELECT actor_type, source FROM audit_log WHERE org_id = $1 AND object_id = $2 AND action = $3', [c.orgId, id, CLOUD_PAUSED_ACTION])).map(
      (row) => `${String(row['actor_type'])}/${String(row['source'])}`,
    ),
  );

const txt = (domain: string): string => `${TXT_PREFIX}.${domain}`;
const fresh = (): string => `pz-${randomUUID().slice(0, 12)}.example.org`;

/** The look that opens the wait, then the clock past the grace: the next look that finds the proof gone releases. */
async function dueForRelease(s: ReverifySweep, c: Company, row: string, domain: string): Promise<void> {
  answers.set(txt(domain), 'ENOTFOUND');
  expect(await s.reverify(c.orgId, row)).toMatchObject({ decision: 'missing' });
  now += 3 * H;
}

beforeAll(() => {
  app = appDatabase();
  system = systemDatabase();
});

beforeEach(() => {
  now = Date.now();
  answers.clear();
});

afterAll(async () => {
  await app.close();
  await system.close();
});

describe('a release of the sweep', () => {
  it('pauses the checks under the minimum interval on the hosts the domain covered, audited by system; the others run', async () => {
    const c = await company();
    const domain = fresh();
    const row = await confirmedRow(c, domain);
    const ids = await checks(c, [
      { host: `db.${domain}`, interval: 60 },
      { host: `api.${domain}`, interval: 300 },
      { host: `db.other-${domain}`, interval: 60 },
    ]);
    const s = sweep();
    await dueForRelease(s, c, row, domain);
    expect(await s.reverify(c.orgId, row)).toEqual({ status: 'looked', look: 'not_found', decision: 'release', pagesReleased: 0, checksPaused: 1 });
    expect(await pausesOf(c, ids)).toEqual(['domain_revoked', null, null]);
    expect(await pauseEntries(c, ids[0] ?? '')).toEqual(['system/system']);
    // a settle that comes again (the row is not confirmed any more) changes nothing
    now += 2 * H;
    expect(await s.reverify(c.orgId, row)).toEqual({ status: 'skipped', reason: 'not_confirmed' });
    expect(await pauseEntries(c, ids[0] ?? '')).toHaveLength(1);
  });

  it('two workers at once: one release, every check paused once', async () => {
    const c = await company();
    const domain = fresh();
    const row = await confirmedRow(c, domain);
    const ids = await checks(c, [{ host: `db.${domain}`, interval: 60 }, { host: `a.${domain}`, interval: 30 }]);
    await dueForRelease(sweep(), c, row, domain);
    const [one, two] = await Promise.all([sweep().tick(), sweep().tick()]);
    expect((one?.released ?? 0) + (two?.released ?? 0)).toBe(1);
    expect((one?.checksPaused ?? 0) + (two?.checksPaused ?? 0)).toBe(2);
    expect(await pausesOf(c, ids)).toEqual(['domain_revoked', 'domain_revoked']);
    for (const id of ids) expect(await pauseEntries(c, id)).toHaveLength(1);
  });

  it('a save of a check holding the company row is waited for: the release plans with the saved interval', async () => {
    const c = await company();
    const domain = fresh();
    const row = await confirmedRow(c, domain);
    const [check] = await checks(c, [{ host: `db.${domain}`, interval: 60 }]);
    const s = sweep();
    await dueForRelease(s, c, row, domain);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked: () => void = () => undefined;
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    const save = app.tenant(c.orgId, async ({ query }) => {
      await query('SELECT id FROM orgs WHERE id = $1 FOR NO KEY UPDATE', [c.orgId]);
      await query('UPDATE checks SET interval_s = 300 WHERE org_id = $1 AND id = $2', [c.orgId, check]);
      locked();
      await held;
    });
    await isLocked;
    let settled = false;
    const look = s.reverify(c.orgId, row).then((result) => {
      settled = true;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(settled).toBe(false);
    release();
    await save;
    expect(await look).toMatchObject({ decision: 'release', checksPaused: 0 });
    expect(await pausesOf(c, [check ?? ''])).toEqual([null]);
  });

  it('every check of the company is read, a page at a time', async () => {
    const c = await company();
    const domain = fresh();
    const row = await confirmedRow(c, domain);
    // pages of 2 over 5 checks, oldest first: the fast ones (60 s) pause, the slow ones (300 s) are counted and run
    const ids = await checks(c, [1, 2, 3, 4, 5].map((n) => ({ host: `h${String(n)}.${domain}`, interval: n % 2 === 0 ? 300 : 60 })));
    const s = sweep({ checksPage: 2 });
    await dueForRelease(s, c, row, domain);
    expect(await s.reverify(c.orgId, row)).toMatchObject({ decision: 'release', checksPaused: 3 });
    expect(await pausesOf(c, ids)).toEqual(['domain_revoked', null, 'domain_revoked', null, 'domain_revoked']);
  });

  it.each([
    ['kept', false],
    ['deleted before the pause', true],
  ])('a pause left pending (an API look over the bound, or a crash after a release), the row %s, is done by the next company pass, once', async (_name, deleted) => {
    const c = await company();
    const domain = fresh();
    const row = await confirmedRow(c, domain);
    const [fast] = await checks(c, [{ host: `db.${domain}`, interval: 60 }]);
    // what an API look whose company had too many candidates commits: the row revoked, its outcome entry marked pending
    await app.tenant(c.orgId, async ({ query }) => {
      await query('UPDATE domain_verifications SET verified_at = NULL WHERE org_id = $1 AND id = $2', [c.orgId, row]);
      const after = { verified_at: null, outcome: 'not_found', ...pendingMark(domain, 'dns') };
      await query(AUDIT_SQL, [c.orgId, uuidv7(), 'domains.verify.outcome', 'domain', row, JSON.stringify({ after }), AUDIT_SOURCE]);
    });
    if (deleted) await app.tenant(c.orgId, ({ query }) => query('DELETE FROM domain_verifications WHERE org_id = $1 AND id = $2', [c.orgId, row]));
    const s = sweep();
    expect(await s.companyPass(c.orgId, 5)).toMatchObject({ checksPaused: 1 });
    expect(await pausesOf(c, [fast ?? ''])).toEqual(['domain_revoked']);
    expect(await s.companyPass(c.orgId, 5)).toMatchObject({ checksPaused: 0 });
    expect(await pauseEntries(c, fast ?? '')).toHaveLength(1);
    const done = await app.tenant(c.orgId, async ({ query }) => (await query('SELECT 1 FROM audit_log WHERE org_id = $1 AND object_id = $2 AND action = $3', [c.orgId, row, PAUSE_DONE_ACTION])).length);
    expect(done).toBe(1);
  });
});

describe('the scheduler and a paused check', () => {
  it('claims and moves the due row of a paused check but publishes nothing; once resumed it publishes again', async () => {
    // The scheduler claims every due row of the slot: only the checks of this test are left (files run one at a time).
    await removeAllChecks(app, system);
    const c = await createCompany(app, 2, ['fra']);
    const [running, paused] = c.checkIds;
    await app.tenant(c.orgId, ({ query }) => query(`UPDATE checks SET cloud_paused_reason = 'domain_revoked', cloud_paused_at = now() WHERE org_id = $1 AND id = $2`, [c.orgId, paused]));
    const published: OutgoingMessage[] = [];
    const fake = {
      publish: (messages: readonly OutgoingMessage[]): Promise<void> => {
        published.push(...messages);
        return Promise.resolve();
      },
    };
    const clock = testClock(Date.now());
    const scheduler = new Scheduler({ db: system, broker: fake, logger: silentLogger, now: clock.now });
    const ours = (): string[] =>
      published
        .map((message) => decodeJob(message.body))
        .filter((job) => job?.orgId === c.orgId)
        .map((job) => job?.checkId ?? '')
        .sort();
    expect((await scheduler.tick()).seeded).toBe(2);
    clock.advance(30_000);
    expect((await scheduler.tick()).claimed).toBe(2);
    expect(ours()).toEqual([running]);
    // the due row of the paused check moved on too: it is not claimed again and again
    for (const due of (await dueOf(app, c.orgId)).values()) expect(due).toBeGreaterThan(clock.now());

    await app.tenant(c.orgId, ({ query }) => query('UPDATE checks SET cloud_paused_reason = NULL, cloud_paused_at = NULL WHERE org_id = $1 AND id = $2', [c.orgId, paused]));
    published.length = 0;
    clock.advance(30_000);
    expect((await scheduler.tick()).claimed).toBe(2);
    expect(ours()).toEqual([running, paused].sort());
  });
});
