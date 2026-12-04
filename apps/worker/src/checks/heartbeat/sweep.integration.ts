// The heartbeat sweep against the slot database: seed, claim with a lease, one snapshot of the log, results once per round, next due.
// The times of signals and creation are stamped by the database, so the cases use schedules whose answer does not depend on the hour:
// a cron that never fires again (no_data, unless a run is open) and an hourly one created just now (nothing due yet).
import { createHash, randomBytes } from 'node:crypto';
import { encrypt } from '@dozor/crypto/envelope';
import { parseKeyring } from '@dozor/crypto/keyring';
import { Secret } from '@dozor/crypto/redact';
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { silentLogger } from '../../logger.ts';
import { type App, appDatabase, type Company, createCompany, dueOf, removeAllChecks, type System, systemDatabase } from '../../integration/support.ts';
import { HeartbeatSweep } from './sweep.ts';

const keyring = parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`);

let app: App;
let system: System;
beforeAll(() => {
  app = appDatabase();
  system = systemDatabase();
});
afterAll(async () => {
  await app.close();
  await system.close();
});
beforeEach(async () => {
  await removeAllChecks(app, system);
});

async function addHeartbeat(c: Company, config: unknown): Promise<string> {
  const id = uuidv7();
  const token = randomBytes(24).toString('base64url');
  const hash = createHash('sha256').update(token).digest();
  const enc = encrypt(keyring, { purpose: 'heartbeat-token', orgId: c.orgId, checkId: id }, new Secret(token));
  await app.tenant(c.orgId, async ({ query }) => {
    await query(
      `INSERT INTO checks (org_id, id, service_id, kind, config, interval_s, run_from, heartbeat_token_hash, heartbeat_token_enc)
       VALUES ($1, $2, $3, 'heartbeat', $4, 30, '{}', $5, $6)`,
      [c.orgId, id, c.serviceId, JSON.stringify(config), hash, enc],
    );
  });
  return id;
}

async function signal(c: Company, checkId: string, event: 'ping' | 'start' | 'finish' | 'fail'): Promise<void> {
  await app.tenant(c.orgId, async ({ query }) => {
    await query('INSERT INTO heartbeat_runs (org_id, id, check_id, event) VALUES ($1, $2, $3, $4)', [c.orgId, uuidv7(), checkId, event]);
  });
  // distinct milliseconds, so the order of the signals is the order of their stamps
  await new Promise((resolve) => setTimeout(resolve, 5));
}

const results = (c: Company) =>
  app.tenant(c.orgId, async ({ query }) => query('SELECT check_id, env_id, location, outcome, error, round_at FROM check_results_of_org ORDER BY check_id'));

const NEVER = { cron: '0 0 30 2 *', tz: 'UTC', grace_min: 15 };
const HOURLY = { cron: '0 * * * *', tz: 'Europe/Berlin', grace_min: 15 };

describe('HeartbeatSweep', () => {
  it('schedules heartbeat checks, judges each from its log and writes once per round', async () => {
    const c = await createCompany(app, 0);
    const never = await addHeartbeat(c, NEVER);
    const running = await addHeartbeat(c, NEVER);
    const hourly = await addHeartbeat(c, HOURLY);
    const broken = await addHeartbeat(c, { cron: '0 * * * *', tz: 'UTC', grace_min: 15, extra: true });
    // an open run: /start after the last ping (firstStart is the first /start after it)
    await signal(c, running, 'start');
    await signal(c, running, 'ping');
    await signal(c, running, 'start');
    await signal(c, running, 'start');
    // a run that ended: no open run any more
    await signal(c, never, 'start');
    await signal(c, never, 'finish');

    const sweep = new HeartbeatSweep({ app, system, logger: silentLogger, seedEveryMs: 0 });
    const first = await sweep.tick();
    expect(first).toMatchObject({ seeded: 4, claimed: 4, failed: 0 });
    // Exactly two rows: one per enabled environment (the disabled one gets none) of the never-firing check without an open run and
    // of the broken one. The check with an open run (no due fire is not a configuration error then) and the hourly one created just
    // now (no fire since) have none.
    const row = (checkId: string, error: string) => ({ check_id: checkId, env_id: c.envId, location: 'heartbeat', outcome: 'no_data', error, round_at: expect.any(Date) as unknown });
    const rows = await results(c);
    expect(rows).toEqual([row(never, 'heartbeat_never_fires'), row(broken, 'config_invalid')].sort((a, b) => a.check_id.localeCompare(b.check_id)));
    for (const written of rows) expect((written['round_at'] as Date).getTime() % 30_000).toBe(0);

    // every check is due again within its interval
    const due = await dueOf(app, c.orgId);
    const now = Date.now();
    for (const id of [never, running, hourly, broken]) {
      expect(due.get(id)).toBeGreaterThan(now - 5_000);
      expect(due.get(id)).toBeLessThanOrEqual(now + 31_000);
    }

    // nothing is due now: the next tick claims nothing and writes nothing
    expect(await sweep.tick()).toMatchObject({ claimed: 0, written: 0 });
  });

  it('a claimed row is leased: a second sweep does not take it while the first evaluates', async () => {
    const c = await createCompany(app, 0);
    await addHeartbeat(c, HOURLY);
    const one = new HeartbeatSweep({ app, system, logger: silentLogger });
    const two = new HeartbeatSweep({ app, system, logger: silentLogger });
    await one.seed();
    const claimed = await one.claim(10);
    expect(claimed).toHaveLength(1);
    expect(await two.claim(10)).toHaveLength(0);
  });

  it('evaluations of one check at the same time write a round once (the due row lock serialises them)', async () => {
    const c = await createCompany(app, 0);
    const ids = await Promise.all(Array.from({ length: 5 }, () => addHeartbeat(c, NEVER)));
    const sweep = new HeartbeatSweep({ app, system, logger: silentLogger });
    await sweep.seed();
    await Promise.all(ids.flatMap((checkId) => Array.from({ length: 3 }, () => sweep.evaluate({ orgId: c.orgId, checkId, intervalS: 3600 }))));
    const rows = await results(c);
    // one period of an hour: every evaluation judges the same round
    expect(rows.map((written) => written['check_id']).sort()).toEqual([...ids].sort());
  });

  it('evaluating the same round twice writes it once', async () => {
    const c = await createCompany(app, 0);
    const id = await addHeartbeat(c, NEVER);
    const sweep = new HeartbeatSweep({ app, system, logger: silentLogger });
    const check = { orgId: c.orgId, checkId: id, intervalS: 30 };
    // a check without a due row is not evaluated (it was deleted, or not seeded yet)
    expect(await sweep.evaluate(check)).toBe(0);
    await sweep.seed();
    const written = [await sweep.evaluate(check), await sweep.evaluate(check)];
    // the second one falls into the same 30 s period unless the clock crossed its end in between
    expect(written[0]).toBe(1);
    expect((await results(c)).length).toBe(1 + (written[1] === 1 ? 1 : 0));
  });
});
