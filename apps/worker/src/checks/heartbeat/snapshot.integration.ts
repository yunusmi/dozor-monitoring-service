// SNAPSHOT_SQL of the sweep against the slot database (T-192): its top-1 lookups per event return exactly what the aggregate over the
// whole log returns (the first form of T-171, REFERENCE_SQL below), after every burst of signals of many seeded random logs and of the
// edges written by hand. The signals are stamped by the database: the signals of one transaction share its millisecond (at is now() cut to
// milliseconds), so a burst is how two signals get the same time. The plans of the statement are proved in
// packages/database/src/client/integration/migrations.integration.ts (0004-10).
import { createHash, randomBytes } from 'node:crypto';
import { encrypt } from '@dozor/crypto/envelope';
import { parseKeyring } from '@dozor/crypto/keyring';
import { Secret } from '@dozor/crypto/redact';
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type App, appDatabase, type Company, createCompany } from '../../integration/support.ts';
import { SNAPSHOT_SQL } from './sweep.ts';

type Event = 'ping' | 'start' | 'finish' | 'fail';
const EVENTS: readonly Event[] = ['ping', 'start', 'finish', 'fail'];

/** What the snapshot has to return: the newest signal of each event since the creation, the first start after every end signal. */
const REFERENCE_SQL = `WITH c AS (
    SELECT config, date_trunc('milliseconds', created_at) AS since_at FROM checks WHERE org_id = $1 AND id = $2 AND kind = 'heartbeat'
  ), e AS (
    SELECT r.event, date_trunc('milliseconds', r.at) AS at FROM heartbeat_runs r, c WHERE r.org_id = $1 AND r.check_id = $2 AND r.at >= c.since_at
  ), l AS (
    SELECT max(at) FILTER (WHERE event = 'ping') AS last_ping, max(at) FILTER (WHERE event = 'start') AS last_start,
           max(at) FILTER (WHERE event = 'finish') AS last_finish, max(at) FILTER (WHERE event = 'fail') AS last_fail FROM e
  )
  SELECT c.config, c.since_at, l.last_ping, l.last_start, l.last_finish, l.last_fail,
         (SELECT min(e.at) FROM e WHERE e.event = 'start'
             AND e.at > coalesce(greatest(l.last_ping, l.last_finish, l.last_fail), '-infinity'::timestamptz)) AS first_start
    FROM c CROSS JOIN l`;

const keyring = parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`);
let app: App;
beforeAll(() => {
  app = appDatabase();
});
afterAll(async () => {
  await app.close();
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function addHeartbeat(c: Company): Promise<string> {
  const id = uuidv7();
  const token = randomBytes(24).toString('base64url');
  const enc = encrypt(keyring, { purpose: 'heartbeat-token', orgId: c.orgId, checkId: id }, new Secret(token));
  await app.tenant(c.orgId, async ({ query }) => {
    await query(
      `INSERT INTO checks (org_id, id, service_id, kind, config, interval_s, run_from, heartbeat_token_hash, heartbeat_token_enc)
       VALUES ($1, $2, $3, 'heartbeat', $4, 30, '{}', $5, $6)`,
      [c.orgId, id, c.serviceId, JSON.stringify({ cron: '0 2 * * *', tz: 'UTC', grace_min: 15 }), createHash('sha256').update(token).digest(), enc],
    );
  });
  return id;
}

/** Signals in ONE transaction (they share its millisecond); then a pause, so the next burst has a later one. Returns their time. */
async function burst(c: Company, checkId: string, events: readonly Event[]): Promise<number> {
  const at = await app.tenant(c.orgId, async ({ query }) => {
    const stamps = new Set<number>();
    for (const event of events) {
      const row = (await query('INSERT INTO heartbeat_runs (org_id, id, check_id, event) VALUES ($1, $2, $3, $4) RETURNING at', [c.orgId, uuidv7(), checkId, event]))[0];
      stamps.add(row?.['at'] instanceof Date ? row['at'].getTime() : Number.NaN);
    }
    return [...stamps];
  });
  await sleep(3);
  if (at.length !== 1 || !Number.isFinite(at[0])) throw new Error('a burst did not share one time');
  return at[0] ?? Number.NaN;
}

/** The snapshot of the sweep without its clock, and the reference, from the same transaction. */
const both = (c: Company, checkId: string): Promise<{ snapshot: Record<string, unknown>; reference: Record<string, unknown> }> =>
  app.tenant(c.orgId, async ({ query }) => {
    const row = (await query(SNAPSHOT_SQL, [c.orgId, checkId]))[0] ?? {};
    const snapshot = Object.fromEntries(Object.entries(row).filter(([key]) => key !== 'now_at'));
    return { snapshot, reference: (await query(REFERENCE_SQL, [c.orgId, checkId]))[0] ?? {} };
  });

const time = (row: Record<string, unknown>, key: string): number | null => {
  const value = row[key];
  return value instanceof Date ? value.getTime() : null;
};

/** mulberry32: the same logs on every run. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

describe('SNAPSHOT_SQL (T-192)', () => {
  it('returns what the aggregate over the whole log returns, after every burst of seeded random logs', async () => {
    const c = await createCompany(app, 0);
    const next = random(192);
    // starts are frequent (runs in progress), fails rare; one log of starts only and one without starts
    const pools: readonly (readonly Event[])[] = [
      ['ping', 'start', 'start', 'finish', 'fail'],
      ['start', 'start', 'start', 'finish'],
      ['start'],
      ['ping', 'finish', 'fail'],
      EVENTS,
      ['start', 'start', 'ping', 'ping', 'fail'],
    ];
    let compared = 0;
    for (const pool of pools) {
      const checkId = await addHeartbeat(c);
      const empty = await both(c, checkId);
      expect(empty.snapshot).toEqual(empty.reference);
      for (let i = 0; i < 12; i += 1) {
        const size = 1 + Math.floor(next() * 3);
        const events = Array.from({ length: size }, () => pool[Math.floor(next() * pool.length)] ?? 'ping');
        await burst(c, checkId, events);
        const { snapshot, reference } = await both(c, checkId);
        expect(snapshot, `${pool.join(',')} after burst ${String(i)}`).toEqual(reference);
        compared += 1;
      }
    }
    expect(compared).toBe(72);
  });

  it('the run in progress begins in the millisecond after the newest end: a start in the same millisecond is not of it', async () => {
    const c = await createCompany(app, 0);
    const checkId = await addHeartbeat(c);
    await burst(c, checkId, ['start']);
    const end = await burst(c, checkId, ['fail', 'start', 'ping']);
    let view = await both(c, checkId);
    expect(view.snapshot).toEqual(view.reference);
    // the start of the end's millisecond is the newest start, but no run is in progress
    expect(time(view.snapshot, 'last_start')).toBe(end);
    expect(time(view.snapshot, 'first_start')).toBeNull();

    const first = await burst(c, checkId, ['start', 'start']);
    await burst(c, checkId, ['start']);
    view = await both(c, checkId);
    expect(view.snapshot).toEqual(view.reference);
    expect(time(view.snapshot, 'first_start')).toBe(first);
  });

  it('the newest end is the newest of ping, finish and fail, whichever it is', async () => {
    const c = await createCompany(app, 0);
    for (const last of ['ping', 'finish', 'fail'] as const) {
      const checkId = await addHeartbeat(c);
      const others = (['ping', 'finish', 'fail'] as const).filter((event) => event !== last);
      for (const event of others) await burst(c, checkId, [event]);
      await burst(c, checkId, ['start']);
      const end = await burst(c, checkId, [last]);
      const start = await burst(c, checkId, ['start']);
      // a later start of the same run
      await burst(c, checkId, ['start']);
      const view = await both(c, checkId);
      expect(view.snapshot).toEqual(view.reference);
      expect(time(view.snapshot, `last_${last}`)).toBe(end);
      expect(time(view.snapshot, 'first_start')).toBe(start);
    }
  });

  it('a check with no signal: every event field and the open run are null, the creation is read', async () => {
    const c = await createCompany(app, 0);
    const checkId = await addHeartbeat(c);
    const { snapshot, reference } = await both(c, checkId);
    expect(snapshot).toEqual(reference);
    expect(snapshot).toMatchObject({ last_ping: null, last_start: null, last_finish: null, last_fail: null, first_start: null });
    expect(snapshot['since_at']).toBeInstanceOf(Date);
  });
});
