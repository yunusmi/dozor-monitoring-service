import { jitterMs } from '@dozor/core/checks';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Broker, BrokerUnavailableError } from '../amqp/broker.ts';
import { silentLogger } from '../logger.ts';
import { Scheduler } from '../schedule/scheduler.ts';
import {
  AMQP_URL,
  type App,
  appDatabase,
  broker,
  createCompany,
  drainJobs,
  dueOf,
  purgeQueues,
  removeAllChecks,
  type System,
  systemDatabase,
  testClock,
} from './support.ts';

const INTERVAL = 30_000;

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
  await purgeQueues();
});

/**
 * A broker of the slot that waits longer for publish confirms than the production default (5 s): persistent messages are confirmed
 * after the broker's disk write, which a loaded dev machine can hold up for seconds (T-278).
 */
function patientBroker(name: string): Broker {
  return new Broker({ url: AMQP_URL, logger: silentLogger, connectionName: name, backoff: { initialMs: 50, maxMs: 500, factor: 2 }, confirmTimeoutMs: 20_000 });
}

/** Slots of each check in the jobs, sorted. */
function slotsByCheck(jobs: readonly { checkId: string; slotAt: number }[]): Map<string, number[]> {
  const map = new Map<string, number[]>();
  for (const job of jobs) map.set(job.checkId, [...(map.get(job.checkId) ?? []), job.slotAt]);
  for (const list of map.values()) list.sort((a, b) => a - b);
  return map;
}

function expectConsecutive(slots: readonly number[], count: number): void {
  expect(slots).toHaveLength(count);
  for (let i = 1; i < slots.length; i += 1) expect(slots[i]! - slots[i - 1]!).toBe(INTERVAL);
}

describe('scheduler', () => {
  it('two instances claiming at the same time publish every slot exactly once', async () => {
    const company = await createCompany(app, 12);
    const clock = testClock(Date.now());
    const brokers = [patientBroker('it-a'), patientBroker('it-b')];
    const systems = [systemDatabase(), systemDatabase()];
    try {
      await Promise.all(brokers.map((b) => b.start()));
      // Small batches, so the two instances interleave their claims over the same rows many times. About 40 claim transactions, each
      // waiting for its publish confirm: the budgets hold on a loaded machine (the scope outlasts the confirm wait, T-278).
      const schedulers = brokers.map(
        (b, i) => new Scheduler({ db: systems[i]!, broker: b, logger: silentLogger, now: clock.now, batchSize: 2, scopeTimeoutMs: 25_000 }),
      );
      const seeded = await Promise.all(schedulers.map((s) => s.tick()));
      expect(seeded.reduce((sum, r) => sum + r.seeded, 0)).toBe(12);
      expect(seeded.reduce((sum, r) => sum + r.published, 0)).toBe(0);
      const steps = 6;
      for (let step = 0; step < steps; step += 1) {
        clock.advance(INTERVAL);
        const reports = await Promise.all([...schedulers, ...schedulers].map((s) => s.tick()));
        expect(reports.reduce((sum, r) => sum + r.claimed, 0)).toBe(12);
      }
      const jobs = (await drainJobs()).filter((job) => job.orgId === company.orgId);
      // 12 checks x 1 enabled environment x 2 locations x 6 slots; the disabled environment never runs.
      expect(jobs).toHaveLength(12 * 2 * steps);
      expect(new Set(jobs.map((job) => job.key)).size).toBe(jobs.length);
      expect(new Set(jobs.map((job) => job.envId))).toEqual(new Set([company.envId]));
      expect(new Set(jobs.map((job) => job.location))).toEqual(new Set(['fra', 'hel']));
      const fra = slotsByCheck(jobs.filter((job) => job.location === 'fra'));
      expect(fra.size).toBe(12);
      for (const slots of fra.values()) expectConsecutive(slots, steps);
    } finally {
      await Promise.all(brokers.map((b) => b.close()));
      await Promise.all(systems.map((s) => s.close()));
    }
  });

  it('jitters the checks over the interval instead of running them at once', async () => {
    // Fixed ids and a clock on a multiple of the interval: the offsets, and so the expected counts, are known in advance.
    const ids = Array.from({ length: 40 }, (_, i) => `0190a1b2-c3d4-7e5f-8a9b-${(i + 1).toString(16).padStart(12, '0')}`);
    const early = ids.filter((id) => jitterMs(id, 30) > 0 && jitterMs(id, 30) <= 5_000).length;
    expect(early).toBeGreaterThan(0);
    expect(early).toBeLessThan(20);
    await createCompany(app, 40, ['fra', 'hel'], ids);
    const clock = testClock(Math.floor(Date.now() / INTERVAL) * INTERVAL);
    const b = broker();
    const db = systemDatabase();
    try {
      await b.start();
      const scheduler = new Scheduler({ db, broker: b, logger: silentLogger, now: clock.now });
      await scheduler.tick();
      // In the first 5 s of the interval only a part of the checks is due.
      clock.advance(5_000);
      expect((await scheduler.tick()).claimed).toBe(early);
      clock.advance(INTERVAL - 5_000);
      expect((await scheduler.tick()).claimed).toBe(40 - early);
    } finally {
      await b.close();
      await db.close();
    }
  });

  it('survives a restart and a failed publish without losing or repeating a slot', async () => {
    const company = await createCompany(app, 5, ['msk']);
    const clock = testClock(Date.now());
    const first = broker('it-first');
    const firstDb = systemDatabase();
    await first.start();
    const before = new Scheduler({ db: firstDb, broker: first, logger: silentLogger, now: clock.now });
    await before.tick();
    clock.advance(INTERVAL);
    expect((await before.tick()).claimed).toBe(5);
    const dueAfterFirst = await dueOf(app, company.orgId);
    // The process goes away.
    await before.stop();
    await first.close();
    await firstDb.close();

    // A publish that fails rolls the claim back: due times stay, nothing is lost.
    clock.advance(INTERVAL);
    const brokenDb = systemDatabase();
    const broken = new Scheduler({
      db: brokenDb,
      broker: { publish: () => Promise.reject(new BrokerUnavailableError('down')) },
      logger: silentLogger,
      now: clock.now,
    });
    await expect(broken.tick()).rejects.toThrow(BrokerUnavailableError);
    expect(await dueOf(app, company.orgId)).toEqual(dueAfterFirst);
    await brokenDb.close();

    // A new process picks up exactly where the old one stopped.
    const second = broker('it-second');
    const secondDb = systemDatabase();
    try {
      await second.start();
      const after = new Scheduler({ db: secondDb, broker: second, logger: silentLogger, now: clock.now });
      expect((await after.tick()).claimed).toBe(5);
      clock.advance(INTERVAL);
      expect((await after.tick()).claimed).toBe(5);
      const jobs = (await drainJobs()).filter((job) => job.orgId === company.orgId);
      expect(new Set(jobs.map((job) => job.key)).size).toBe(jobs.length);
      for (const slots of slotsByCheck(jobs).values()) expectConsecutive(slots, 3);
    } finally {
      await second.close();
      await secondDb.close();
    }
  });

  it('T-238: schedules nothing in an archived environment, and the next slot after a restore', async () => {
    const company = await createCompany(app, 3, ['fra']);
    const setArchived = (archived: boolean) =>
      app.tenant(company.orgId, async ({ query }) =>
        query(`UPDATE environments SET archived_at = ${archived ? 'now()' : 'NULL'} WHERE org_id = $1 AND id = $2`, [company.orgId, company.envId]),
      );
    const clock = testClock(Date.now());
    const b = broker();
    const db = systemDatabase();
    try {
      await b.start();
      const scheduler = new Scheduler({ db, broker: b, logger: silentLogger, now: clock.now });
      await scheduler.tick();
      await setArchived(true);
      clock.advance(INTERVAL);
      // The slots are claimed (the due times move on), but no run is published for the archived environment.
      expect((await scheduler.tick()).claimed).toBe(3);
      expect((await drainJobs()).filter((job) => job.orgId === company.orgId)).toEqual([]);
      await setArchived(false);
      clock.advance(INTERVAL);
      expect((await scheduler.tick()).claimed).toBe(3);
      const jobs = (await drainJobs()).filter((job) => job.orgId === company.orgId);
      expect(jobs).toHaveLength(3);
      expect(new Set(jobs.map((job) => job.envId))).toEqual(new Set([company.envId]));
    } finally {
      await b.close();
      await db.close();
    }
  });

  it('after a long outage runs the latest slot once instead of catching up', async () => {
    const company = await createCompany(app, 3, ['fra']);
    const clock = testClock(Date.now());
    const b = broker();
    const db = systemDatabase();
    try {
      await b.start();
      const scheduler = new Scheduler({ db, broker: b, logger: silentLogger, now: clock.now });
      await scheduler.tick();
      clock.advance(20 * INTERVAL);
      expect((await scheduler.tick()).claimed).toBe(3);
      expect((await scheduler.tick()).claimed).toBe(0);
      const jobs = (await drainJobs()).filter((job) => job.orgId === company.orgId);
      expect(jobs).toHaveLength(3);
      for (const job of jobs) {
        expect(job.slotAt).toBeLessThanOrEqual(clock.now());
        expect(clock.now() - job.slotAt).toBeLessThan(INTERVAL);
        expect(job.expiresAt).toBeGreaterThan(clock.now());
      }
    } finally {
      await b.close();
      await db.close();
    }
  });
});
