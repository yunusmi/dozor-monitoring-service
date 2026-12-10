// The swap expiry sweep (T-260) against fakes: what one company's statement writes, and how a tick walks the companies within its budget.
import type { Row } from '@dozor/database/client';
import { describe, expect, it } from 'vitest';
import { fakeQuery, fakeSystem, fakeTenant, memoryLogger } from '../notifier/core/fakes.test-support.ts';
import { OncallSwapSchema } from '../notifier/core/payload.ts';
import type { Query } from '../notifier/core/rows.ts';
import { DUE_SQL, EXPIRE_SQL, expireDue, SwapExpirySweep } from './expiry.ts';

const NOW = Date.UTC(2026, 11, 10, 9);
const ORG = '0190a1b2-c3d4-7e5f-8a9b-0000000000a0';
const FROM = '0190a1b2-c3d4-7e5f-8a9b-000000000001';
const TO = '0190a1b2-c3d4-7e5f-8a9b-000000000002';
const SCHEDULE = '0190a1b2-c3d4-7e5f-8a9b-000000000004';
const FIRST = '00000000-0000-0000-0000-000000000000';
const id = (n: number): string => `0190a1b2-c3d4-7e5f-8a9b-${String(n).padStart(12, '0')}`;

const request = (n: number, startsAt: number): Row => ({
  id: id(n),
  schedule_id: SCHEDULE,
  from_user_id: FROM,
  to_user_id: TO,
  starts_at: new Date(startsAt),
  ends_at: new Date(startsAt + 3_600_000),
  created_at: new Date(NOW - 86_400_000),
});

/** A company whose pending requests are `due`; the UPDATE writes those in `written` (default all it is given). */
function company(due: Row[], written?: (ids: readonly string[]) => readonly string[]) {
  return fakeQuery(
    () => NOW,
    (sql, values) => {
      if (sql === DUE_SQL) return due;
      if (sql === EXPIRE_SQL) {
        const ids = values[1] as readonly string[];
        return (written ?? ((all) => all))(ids).map((value) => ({ id: value }));
      }
      return undefined;
    },
  );
}

const outboxOf = (statements: readonly { sql: string; values: readonly unknown[] }[]): unknown[] =>
  statements.filter((s) => s.sql.startsWith('INSERT INTO outbox')).map((s) => JSON.parse(String(s.values[1])) as unknown);

describe('expireDue', () => {
  it('locks the started pending requests, writes them expired at the database time and tells the person who asked, once each', async () => {
    const db = company([request(1, NOW - 1), request(2, NOW - 3_600_000)]);
    expect(await expireDue(db.query, ORG, 100, memoryLogger())).toEqual({ read: 2, expired: 2, notices: 2 });
    const due = db.statements.find((s) => s.sql === DUE_SQL);
    expect(due?.values).toEqual([ORG, new Date(NOW), 100]);
    expect(due?.sql).toMatch(/status = 'pending' AND starts_at < \$2/);
    expect(due?.sql).toMatch(/FOR NO KEY UPDATE SKIP LOCKED/);
    expect(db.statements.find((s) => s.sql === EXPIRE_SQL)?.values).toEqual([ORG, [id(1), id(2)], new Date(NOW)]);
    expect(EXPIRE_SQL).toMatch(/AND status = 'pending'/);
    const sqls = db.statements.map((s) => s.sql);
    expect(sqls.indexOf('SELECT id FROM orgs WHERE id = $1 FOR KEY SHARE')).toBeLessThan(sqls.findIndex((s) => s.startsWith('INSERT INTO outbox')));
    const rows = outboxOf(db.statements);
    expect(rows).toEqual([1, 2].map((n) => ({
      v: 1,
      source: 'oncall_swap',
      event: 'oncall.swap.expired',
      userId: FROM,
      requestId: id(n),
      scheduleId: SCHEDULE,
      fromUserId: FROM,
      toUserId: TO,
      startsAt: n === 1 ? NOW - 1 : NOW - 3_600_000,
      endsAt: (n === 1 ? NOW - 1 : NOW - 3_600_000) + 3_600_000,
    })));
    for (const row of rows) expect(OncallSwapSchema.safeParse(row).success).toBe(true);
  });

  it('a request starting exactly now is not expired (it may still be accepted): nothing written', async () => {
    const db = company([request(1, NOW)]);
    expect(await expireDue(db.query, ORG, 100, memoryLogger())).toEqual({ read: 1, expired: 0, notices: 0 });
    expect(db.statements.some((s) => s.sql === EXPIRE_SQL)).toBe(false);
    expect(outboxOf(db.statements)).toEqual([]);
  });

  it('a request whose notice the schema refuses (a swap with oneself) is still expired, without a notice, and logged by id only (m1)', async () => {
    const self = { ...request(2, NOW - 10), to_user_id: FROM };
    const db = company([request(1, NOW - 10), self, request(3, NOW - 10)]);
    const logger = memoryLogger();
    expect(await expireDue(db.query, ORG, 100, logger)).toEqual({ read: 3, expired: 3, notices: 2 });
    expect(db.statements.find((s) => s.sql === EXPIRE_SQL)?.values[1]).toEqual([id(1), id(2), id(3)]);
    expect(outboxOf(db.statements)).toMatchObject([{ requestId: id(1) }, { requestId: id(3) }]);
    expect(logger.lines).toEqual([{ level: 'warn', event: 'oncall.swap_notice_invalid', fields: { orgId: ORG, requestId: id(2) } }]);
  });

  it('a request the API accepted meanwhile (the UPDATE skipped it) gets no expiry notice', async () => {
    const db = company([request(1, NOW - 10), request(2, NOW - 10)], (ids) => ids.filter((value) => value !== id(1)));
    expect(await expireDue(db.query, ORG, 100, memoryLogger())).toEqual({ read: 2, expired: 1, notices: 1 });
    expect(outboxOf(db.statements)).toMatchObject([{ requestId: id(2) }]);
  });

  it('nothing due: no update, no lock on the company, no outbox row', async () => {
    const db = company([]);
    expect(await expireDue(db.query, ORG, 100, memoryLogger())).toEqual({ read: 0, expired: 0, notices: 0 });
    expect(db.statements.map((s) => s.sql)).toEqual(['SELECT now() AS now', DUE_SQL]);
  });

  it('an unreadable row throws before anything is written (never guessed at)', async () => {
    for (const broken of [{ starts_at: null }, { starts_at: new Date(Number.NaN) }, { id: 'x' }, { to_user_id: undefined }, { created_at: '2026-01-01' }]) {
      const db = company([{ ...request(1, NOW - 10), ...broken }]);
      await expect(expireDue(db.query, ORG, 100, memoryLogger())).rejects.toThrow('a swap request row cannot be read');
      expect(db.statements.some((s) => s.sql === EXPIRE_SQL || s.sql.startsWith('INSERT'))).toBe(false);
    }
  });
});

/** Companies 1..n; each has `due` started requests (default one). The process clock moves by `stepMs` per company transaction. */
function world(n: number, options: { stepMs?: number; due?: (org: string) => Row[]; failing?: string } = {}) {
  let clock = 0;
  const orgs = Array.from({ length: n }, (_, i) => id(1000 + i));
  const lists: string[] = [];
  const listQuery: Query = (sql, values = []) => {
    if (!sql.startsWith('SELECT id FROM orgs WHERE id > $1')) throw new Error(`unexpected ${sql}`);
    const after = String(values[0]);
    lists.push(after);
    return Promise.resolve(orgs.filter((org) => org > after).slice(0, Number(values[1])).map((org) => ({ id: org })));
  };
  const visited: string[] = [];
  const app = fakeTenant(() => Promise.resolve([]));
  const tenant: typeof app = {
    orgs: app.orgs,
    tenant: async (orgId, _options, fn) => {
      visited.push(orgId);
      clock += options.stepMs ?? 0;
      if (orgId === options.failing) throw new Error('down');
      const db = company(options.due?.(orgId) ?? [request(1, NOW - 10)]);
      return fn({ query: db.query });
    },
  };
  return { orgs, lists, visited, system: fakeSystem(listQuery), app: tenant, clock: () => clock };
}

describe('SwapExpirySweep', () => {
  it('reads further pages of companies while the budget lasts (review m5); a short page ends the pass, the next tick starts again', async () => {
    const w = world(5);
    const logger = memoryLogger();
    const sweep = new SwapExpirySweep({ system: w.system, app: w.app, logger, orgsPerTick: 2, clock: w.clock });
    expect(await sweep.tick()).toEqual({ orgs: 5, expired: 5, notices: 5, failed: 0 });
    expect(w.lists).toEqual([FIRST, w.orgs[1], w.orgs[3]]);
    expect(await sweep.tick()).toMatchObject({ orgs: 5 });
    expect(w.lists.at(3)).toBe(FIRST);
    expect(w.visited).toEqual([...w.orgs, ...w.orgs]);
    expect(logger.events()).toContain('oncall.swaps_expired');
  });

  it('a spent budget stops before the next page and the next tick goes on after the last company visited', async () => {
    const w = world(6, { stepMs: 400 });
    const sweep = new SwapExpirySweep({ system: w.system, app: w.app, logger: memoryLogger(), orgsPerTick: 2, budgetMs: 1_000, clock: w.clock });
    expect((await sweep.tick()).orgs).toBe(3);
    expect(w.lists).toEqual([FIRST, w.orgs[1]]);
    expect((await sweep.tick()).orgs).toBe(3);
    expect(w.lists.at(2)).toBe(w.orgs[2]);
    expect(w.visited).toEqual(w.orgs);
  });

  it('a company id it cannot read fails the tick before any company is touched', async () => {
    const w = world(2);
    const broken = fakeSystem(() => Promise.resolve([{ id: 'not-a-uuid' }, { id: w.orgs[0] }]));
    const sweep = new SwapExpirySweep({ system: broken, app: w.app, logger: memoryLogger(), clock: w.clock });
    await expect(sweep.tick()).rejects.toThrow('an orgs row cannot be read');
    expect(w.visited).toEqual([]);
  });

  it('a spent time budget ends the tick; the next one goes on after the last company visited', async () => {
    const w = world(10, { stepMs: 400 });
    const sweep = new SwapExpirySweep({ system: w.system, app: w.app, logger: memoryLogger(), orgsPerTick: 100, budgetMs: 1_000, clock: w.clock });
    expect((await sweep.tick()).orgs).toBe(3);
    expect((await sweep.tick()).orgs).toBe(3);
    expect(w.visited).toEqual(w.orgs.slice(0, 6));
  });

  it('a budget smaller than one company still visits one per tick (a pass always moves on)', async () => {
    const w = world(3, { stepMs: 5_000 });
    const sweep = new SwapExpirySweep({ system: w.system, app: w.app, logger: memoryLogger(), budgetMs: 1, clock: w.clock });
    for (let i = 0; i < 3; i += 1) expect((await sweep.tick()).orgs).toBe(1);
    expect(w.visited).toEqual(w.orgs);
  });

  it('a full page of one company is followed by another while the budget lasts', async () => {
    let pages = 0;
    const w = world(1, { due: () => (pages++ < 2 ? [request(1, NOW - 10), request(2, NOW - 10)] : [request(3, NOW - 10)]) });
    const sweep = new SwapExpirySweep({ system: w.system, app: w.app, logger: memoryLogger(), requestsPerStatement: 2, clock: w.clock });
    expect(await sweep.tick()).toEqual({ orgs: 1, expired: 5, notices: 5, failed: 0 });
    expect(w.visited).toHaveLength(3);
  });

  it('a company that fails is logged and skipped, the others go on', async () => {
    const failing = id(1001);
    const w = world(3, { failing });
    const logger = memoryLogger();
    const sweep = new SwapExpirySweep({ system: w.system, app: w.app, logger, clock: w.clock });
    expect(await sweep.tick()).toEqual({ orgs: 3, expired: 2, notices: 2, failed: 1 });
    expect(w.visited).toEqual(w.orgs);
    expect(logger.lines.find((line) => line.event === 'oncall.swap_expiry_failed')?.fields).toEqual({ orgId: failing });
  });

  it('stop() ends the pass after the current company and is awaited; the next start goes on from there', async () => {
    const w = world(5);
    const held: { release: () => void; stopping: Promise<void> | null; sweep: SwapExpirySweep | null } = { release: () => undefined, stopping: null, sweep: null };
    const app = {
      ...w.app,
      tenant: async <T,>(orgId: string, o: { readonly timeoutMs?: number }, fn: (scope: { readonly query: Query }) => Promise<T>): Promise<T> => {
        if (orgId === w.orgs[1] && held.stopping === null) {
          held.stopping = held.sweep?.stop() ?? null;
          await new Promise<void>((resolve) => (held.release = resolve));
        }
        return w.app.tenant(orgId, o, fn);
      },
    };
    const sweep = new SwapExpirySweep({ system: w.system, app, logger: memoryLogger(), tickMs: 60_000, clock: w.clock });
    held.sweep = sweep;
    sweep.start();
    await new Promise((resolve) => setTimeout(resolve, 20));
    let stopped = false;
    if (held.stopping === null) throw new Error('the sweep never reached the second company');
    void held.stopping.then(() => (stopped = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stopped).toBe(false); // waits for the company in flight
    held.release();
    await held.stopping;
    expect(w.visited).toEqual(w.orgs.slice(0, 2));
    sweep.start();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await sweep.stop();
    expect(w.visited).toEqual(w.orgs);
  });

  it('refuses options that are not positive whole numbers', () => {
    const w = world(1);
    for (const bad of [{ tickMs: 0 }, { orgsPerTick: Number.NaN }, { requestsPerStatement: 1.5 }, { budgetMs: -1 }]) {
      expect(() => new SwapExpirySweep({ system: w.system, app: w.app, logger: memoryLogger(), ...bad })).toThrow(RangeError);
    }
  });
});
