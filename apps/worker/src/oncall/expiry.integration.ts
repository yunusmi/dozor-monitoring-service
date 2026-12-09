// The swap expiry sweep (T-260, former T-262) against the database of the slot (DOZOR_IT_SLOT): a pending request whose shift has
// started becomes expired exactly once, with exactly one notice to the person who asked, although two sweeps run at once; a request
// still ahead, an accepted one and a request of another company are left alone.
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type App, appDatabase, type Company, createCompany, type System, systemDatabase } from '../integration/support.ts';
import { memoryLogger } from '../notifier/core/fakes.test-support.ts';
import { OncallSwapSchema } from '../notifier/core/payload.ts';
import { expireDue, SwapExpirySweep } from './expiry.ts';

let app: App;
let system: System;
const HOUR = 3_600_000;

beforeAll(() => {
  app = appDatabase();
  system = systemDatabase();
});

afterAll(async () => {
  await app.close();
  await system.close();
});

interface Setup {
  readonly c: Company;
  readonly from: string;
  readonly to: string;
  readonly scheduleId: string;
}

async function member(c: Company): Promise<string> {
  const userId = uuidv7();
  await app.tenant(c.orgId, { userId }, async ({ query }) => {
    await query("INSERT INTO users (id, email, locale, timezone) VALUES ($1, $2, 'ru', 'Europe/Moscow')", [userId, `${userId}@example.invalid`]);
    await query("INSERT INTO memberships (org_id, user_id, role, scope_kind, env_scope) VALUES ($1, $2, 'engineer', 'all', '{}')", [c.orgId, userId]);
  });
  return userId;
}

async function setup(): Promise<Setup> {
  const c = await createCompany(app, 0);
  const from = await member(c);
  const to = await member(c);
  const scheduleId = uuidv7();
  await app.tenant(c.orgId, async ({ query }) => {
    await query(
      `INSERT INTO schedules (org_id, id, name, timezone, handoff_dow, handoff_time, anchor_date, same_person_both_layers)
       VALUES ($1, $2, 'Primary', 'Europe/Berlin', 1, '10:00', '2026-11-30', false)`,
      [c.orgId, scheduleId],
    );
    await query(
      `INSERT INTO schedule_layers (org_id, id, schedule_id, kind, rotation_days, members, offset_days, restrictions)
       VALUES ($1, $2, $3, 'primary', 7, $4, 0, '[]'::jsonb)`,
      [c.orgId, uuidv7(), scheduleId, [from, to]],
    );
  });
  return { c, from, to, scheduleId };
}

/** A request of `s` starting `offsetMs` from now (the database clock), one hour long. */
async function request(s: Setup, offsetMs: number, status: 'pending' | 'accepted' = 'pending'): Promise<string> {
  const id = uuidv7();
  await app.tenant(s.c.orgId, async ({ query }) => {
    await query(
      `INSERT INTO swap_requests (org_id, id, schedule_id, from_user_id, to_user_id, starts_at, ends_at)
       VALUES ($1, $2, $3, $4, $5, now() + $6 * interval '1 millisecond', now() + ($6 + ${HOUR}) * interval '1 millisecond')`,
      [s.c.orgId, id, s.scheduleId, s.from, s.to, offsetMs],
    );
    if (status === 'accepted') await query("UPDATE swap_requests SET status = 'accepted', decided_at = now() WHERE org_id = $1 AND id = $2", [s.c.orgId, id]);
  });
  return id;
}

async function stateOf(s: Setup, id: string): Promise<{ status: unknown; decided: unknown; notices: Record<string, unknown>[] }> {
  return app.tenant(s.c.orgId, async ({ query }) => {
    const [row] = await query('SELECT status, decided_at IS NOT NULL AS decided FROM swap_requests WHERE org_id = $1 AND id = $2', [s.c.orgId, id]);
    const notices = await query(
      "SELECT kind, status, payload FROM outbox WHERE org_id = $1 AND payload->>'source' = 'oncall_swap' AND payload->>'requestId' = $2 ORDER BY id",
      [s.c.orgId, id],
    );
    return { status: row?.['status'], decided: row?.['decided'], notices };
  });
}

describe('swap expiry', () => {
  it('two transactions at once: the second skips the locked requests; each started request is expired and noticed once', async () => {
    const s = await setup();
    const started = [await request(s, -HOUR), await request(s, -1_000)];
    const ahead = await request(s, HOUR);
    const accepted = await request(s, -HOUR, 'accepted');
    let second: Awaited<ReturnType<typeof expireDue>> | null = null;
    const first = await app.tenant(s.c.orgId, async ({ query }) => {
      const done = await expireDue(query, s.c.orgId, 100, memoryLogger());
      // the first still holds its row locks: the second runs now, in its own transaction
      second = await app.tenant(s.c.orgId, ({ query: other }) => expireDue(other, s.c.orgId, 100, memoryLogger()));
      return done;
    });
    expect(first).toEqual({ read: 2, expired: 2, notices: 2 });
    expect(second).toEqual({ read: 0, expired: 0, notices: 0 });
    // and after the commit there is nothing left to expire
    expect(await app.tenant(s.c.orgId, ({ query }) => expireDue(query, s.c.orgId, 100, memoryLogger()))).toEqual({ read: 0, expired: 0, notices: 0 });
    for (const id of started) {
      const state = await stateOf(s, id);
      expect(state).toMatchObject({ status: 'expired', decided: true });
      expect(state.notices).toHaveLength(1);
      expect(state.notices[0]).toMatchObject({ kind: 'notify', status: 'pending' });
      const payload = OncallSwapSchema.parse(state.notices[0]?.['payload']);
      expect(payload).toMatchObject({ event: 'oncall.swap.expired', userId: s.from, requestId: id, scheduleId: s.scheduleId, fromUserId: s.from, toUserId: s.to });
    }
    expect(await stateOf(s, ahead)).toEqual({ status: 'pending', decided: false, notices: [] });
    expect(await stateOf(s, accepted)).toEqual({ status: 'accepted', decided: true, notices: [] });
  });

  it('two sweeps (two workers) tick at once over all companies: every started request of every company expired once', async () => {
    const a = await setup();
    const b = await setup();
    const ids: [Setup, string][] = [
      [a, await request(a, -HOUR)],
      [a, await request(a, -2 * HOUR)],
      [b, await request(b, -HOUR)],
    ];
    const ahead = await request(b, HOUR);
    const sweeps = [0, 1].map(() => new SwapExpirySweep({ system, app, logger: memoryLogger(), orgsPerTick: 50, requestsPerStatement: 1, budgetMs: 60_000 }));
    // a pass over every company of the slot (several ticks of 50), both sweeps at once
    for (let pass = 0; pass < 1_000; pass += 1) {
      const reports = await Promise.all(sweeps.map((sweep) => sweep.tick()));
      expect(reports.every((report) => report.failed === 0)).toBe(true);
      const states = await Promise.all(ids.map(([s, id]) => stateOf(s, id)));
      if (states.every((state) => state.status === 'expired')) break;
    }
    for (const [s, id] of ids) {
      const state = await stateOf(s, id);
      expect(state.status).toBe('expired');
      expect(state.notices.map((n) => (n['payload'] as Record<string, unknown>)['userId'])).toEqual([s.from]);
    }
    expect((await stateOf(b, ahead)).status).toBe('pending');
  });

  it('a swap with oneself (no CHECK forbids it) is expired without a notice; the other requests of the company expire with theirs', async () => {
    const s = await setup();
    const self = uuidv7();
    await app.tenant(s.c.orgId, ({ query }) =>
      query(
        `INSERT INTO swap_requests (org_id, id, schedule_id, from_user_id, to_user_id, starts_at, ends_at)
         VALUES ($1, $2, $3, $4, $4, now() - interval '1 hour', now() + interval '1 hour')`,
        [s.c.orgId, self, s.scheduleId, s.from],
      ),
    );
    const normal = await request(s, -HOUR);
    const logger = memoryLogger();
    expect(await app.tenant(s.c.orgId, ({ query }) => expireDue(query, s.c.orgId, 100, logger))).toEqual({ read: 2, expired: 2, notices: 1 });
    expect(await stateOf(s, self)).toEqual({ status: 'expired', decided: true, notices: [] });
    expect((await stateOf(s, normal)).notices).toHaveLength(1);
    expect(logger.lines).toEqual([{ level: 'warn', event: 'oncall.swap_notice_invalid', fields: { orgId: s.c.orgId, requestId: self } }]);
  });

  it('RLS: a company scope never sees or expires the requests of another company', async () => {
    const a = await setup();
    const b = await setup();
    const theirs = await request(b, -HOUR);
    expect(await app.tenant(a.c.orgId, ({ query }) => expireDue(query, b.c.orgId, 100, memoryLogger()))).toEqual({ read: 0, expired: 0, notices: 0 });
    expect((await stateOf(b, theirs)).status).toBe('pending');
  });
});
