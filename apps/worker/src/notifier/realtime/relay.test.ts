import type { Row } from '@dozor/database/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OutgoingMessage } from '../../amqp/broker.ts';
import { fakeQuery, memoryLogger } from '../core/fakes.test-support.ts';
import type { Query, SystemRunner } from '../core/rows.ts';
import { REALTIME_BATCH, REALTIME_CLAIM_SQL, REALTIME_MAX_AGE_MS, RealtimeRelay, realtimePublisher } from './relay.ts';

const ORG = '01890000-0000-7000-8000-000000000001';
const ORG2 = '01890000-0000-7000-8000-000000000002';
const AGENT = '01890000-0000-7000-8000-0000000000ab';
const AT = '2026-12-09T12:00:00.000Z';

const event = (org = ORG) => ({ type: 'agent.status', org_id: org, env_id: null, at: AT, data: { agent_id: AGENT, status: 'offline' } });
const row = (id: string, over: Record<string, unknown> = {}): Row => ({ org_id: ORG, id, expired: false, payload: { v: 1, event: event() }, ...over });

/** A system database that records whether each transaction committed or rolled back. */
function recordingSystem(query: Query): SystemRunner & { committed: number; rolledBack: number } {
  const runner = {
    committed: 0,
    rolledBack: 0,
    async system<T>(fn: (scope: { readonly query: Query }) => Promise<T>): Promise<T> {
      try {
        const value = await fn({ query });
        runner.committed += 1;
        return value;
      } catch (error) {
        runner.rolledBack += 1;
        throw error;
      }
    },
  };
  return runner;
}

function setup(batches: Row[][], options: { connected?: boolean; publish?: (m: readonly OutgoingMessage[]) => Promise<void>; batch?: number; roundsPerTick?: number } = {}) {
  let call = 0;
  const { query, statements } = fakeQuery(() => 0, (sql) => (sql === REALTIME_CLAIM_SQL ? (batches[call++] ?? []) : undefined));
  const system = recordingSystem(query);
  const published: OutgoingMessage[][] = [];
  const logger = memoryLogger();
  const relay = new RealtimeRelay({
    system,
    broker: {
      connected: options.connected ?? true,
      publish: options.publish ?? ((messages) => (published.push([...messages]), Promise.resolve())),
    },
    logger,
    ...(options.batch === undefined ? {} : { batch: options.batch }),
    ...(options.roundsPerTick === undefined ? {} : { roundsPerTick: options.roundsPerTick }),
  });
  return { relay, statements, published, logger, system, claims: () => statements.filter((s) => s.sql === REALTIME_CLAIM_SQL) };
}

describe('REALTIME_CLAIM_SQL', () => {
  it('takes only pending realtime rows in the order of their index, skips rows another relay holds, deletes them and tells expired by the database clock', () => {
    expect(REALTIME_CLAIM_SQL).toContain("WHERE status = 'pending' AND kind = 'realtime'");
    expect(REALTIME_CLAIM_SQL).toContain('ORDER BY created_at, id');
    expect(REALTIME_CLAIM_SQL).toContain('FOR UPDATE SKIP LOCKED');
    expect(REALTIME_CLAIM_SQL).toContain('DELETE FROM outbox');
    expect(REALTIME_CLAIM_SQL).not.toMatch(/UPDATE outbox|SET status/);
    expect(REALTIME_CLAIM_SQL).toContain('created_at < now() - make_interval(secs => $2::double precision / 1000) AS expired');
    expect(REALTIME_CLAIM_SQL).not.toContain('$4');
  });
});

describe('RealtimeRelay.tick', () => {
  it('publishes sent rows to dozor.realtime, event.<org_id>, the body of the API relay, in id order, then commits', async () => {
    const t = setup([[row('10'), row('9', { org_id: ORG2, payload: { v: 1, event: event(ORG2) } })]]);
    const report = await t.relay.tick();
    expect(report).toEqual({ rounds: 1, published: 2, expired: 0, invalid: 0, publishFailed: false });
    expect(t.claims()[0]?.values).toEqual([REALTIME_BATCH, REALTIME_MAX_AGE_MS, true]);
    expect(t.published).toHaveLength(1);
    const [first, second] = t.published[0] ?? [];
    expect(first?.routingKey).toBe(`event.${ORG2}`);
    expect(second?.routingKey).toBe(`event.${ORG}`);
    expect(first?.exchange).toBe('dozor.realtime');
    expect(JSON.parse(String(second?.body))).toEqual({ kind: 'event', event: event() });
    expect(second?.options).toEqual({ persistent: false, contentType: 'application/json', expiration: String(REALTIME_MAX_AGE_MS) });
    expect(t.system).toMatchObject({ committed: 1, rolledBack: 0 });
  });

  it('orders ids by value, not as text', async () => {
    const ORG3 = '01890000-0000-7000-8000-000000000003';
    const of = (org: string) => ({ org_id: org, payload: { v: 1, event: event(org) } });
    const t = setup([[row('100', of(ORG)), row('99', of(ORG2)), row('1000', of(ORG3))]]);
    await t.relay.tick();
    // the routing key tells the row: 99, 100, 1000 (as text, 1000 would come before 99)
    expect(t.published[0]?.map((m) => m.routingKey)).toEqual([`event.${ORG2}`, `event.${ORG}`, `event.${ORG3}`]);
  });

  it('expired rows are counted and never published', async () => {
    const t = setup([[row('1', { expired: true }), row('2')]]);
    const report = await t.relay.tick();
    expect(report).toMatchObject({ published: 1, expired: 1 });
    expect(t.published[0]).toHaveLength(1);
    expect(t.logger.lines.find((l) => l.event === 'realtime.expired')?.fields).toEqual({ count: 1, maxAgeMs: REALTIME_MAX_AGE_MS });
  });

  it('a payload the API relay would refuse, or a row without a clear expired flag, is deleted unpublished and counted (no content logged)', async () => {
    const t = setup([
      [
        row('1', { payload: { v: 1, event: { ...event(), extra: 'secret' } } }),
        row('2', { payload: { v: 1, event: event(ORG2) } }),
        row('4', { expired: null }),
        row('3'),
      ],
    ]);
    const report = await t.relay.tick();
    expect(report).toMatchObject({ published: 1, invalid: 3 });
    // the claim alone: the refused rows went with it, nothing else is written
    expect(t.statements).toHaveLength(1);
    expect(t.published[0]?.map((m) => m.routingKey)).toEqual([`event.${ORG}`]);
    expect(JSON.stringify(t.logger.lines)).not.toContain('secret');
    expect(t.logger.events()).toContain('realtime.invalid');
  });

  it('a failed publish rolls the round back (the rows stay pending) and ends the tick', async () => {
    const full = Array.from({ length: 2 }, (_, i) => row(String(i + 1)));
    const t = setup([full, full], { batch: 2, publish: () => Promise.reject(new Error('nacked')) });
    const report = await t.relay.tick();
    expect(report).toEqual({ rounds: 0, published: 0, expired: 0, invalid: 0, publishFailed: true });
    expect(t.system).toMatchObject({ committed: 0, rolledBack: 1 });
    expect(t.claims()).toHaveLength(1);
    expect(t.logger.lines.find((l) => l.event === 'realtime.publish_failed')?.fields).toEqual({ reason: 'Error' });
  });

  it('while the broker is down nothing is sent: only rows past the max age are taken (and written expired)', async () => {
    const t = setup([[row('1', { expired: true })]], { connected: false });
    const report = await t.relay.tick();
    expect(t.claims()[0]?.values).toEqual([REALTIME_BATCH, REALTIME_MAX_AGE_MS, false]);
    expect(report).toMatchObject({ published: 0, expired: 1 });
    expect(t.published).toEqual([]);
  });

  it('a full batch is followed by another round at once, at most roundsPerTick', async () => {
    const full = [row('1'), row('2')];
    const t = setup([full, full, full, full], { batch: 2, roundsPerTick: 3 });
    const report = await t.relay.tick();
    expect(report).toMatchObject({ rounds: 3, published: 6 });
    expect(t.system.committed).toBe(3);
  });

  it('a round that is not full ends the tick; an empty outbox costs one statement and no publish', async () => {
    const t = setup([[row('1')], [row('2')]], { batch: 2 });
    expect((await t.relay.tick()).rounds).toBe(1);
    const empty = setup([]);
    expect(await empty.relay.tick()).toEqual({ rounds: 1, published: 0, expired: 0, invalid: 0, publishFailed: false });
    expect(empty.statements).toHaveLength(1);
    expect(empty.published).toEqual([]);
  });

  it('a database failure throws (the loop logs it and tries again)', async () => {
    const failing: Query = () => Promise.reject(new Error('db down'));
    const relay = new RealtimeRelay({ system: recordingSystem(failing), broker: { connected: true, publish: () => Promise.resolve() }, logger: memoryLogger() });
    await expect(relay.tick()).rejects.toThrow('db down');
  });

  it('refuses broken parameters', () => {
    const base = { system: recordingSystem(fakeQuery(() => 0).query), broker: { connected: true, publish: () => Promise.resolve() }, logger: memoryLogger() };
    expect(() => new RealtimeRelay({ ...base, batch: 0 })).toThrow(RangeError);
    expect(() => new RealtimeRelay({ ...base, batch: Number.NaN })).toThrow(RangeError);
    expect(() => new RealtimeRelay({ ...base, roundsPerTick: 0 })).toThrow(RangeError);
    expect(() => new RealtimeRelay({ ...base, maxAgeMs: Number.NaN })).toThrow(RangeError);
  });
});

describe('RealtimeRelay start/stop', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('ticks on its timer until stopped, and a failing tick is logged, not fatal', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const query: Query = (sql) => {
      if (sql === REALTIME_CLAIM_SQL) calls += 1;
      return calls === 1 ? Promise.reject(new Error('db down')) : Promise.resolve([]);
    };
    const logger = memoryLogger();
    const relay = new RealtimeRelay({ system: recordingSystem(query), broker: { connected: true, publish: () => Promise.resolve() }, logger, tickMs: 100 });
    relay.start();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(250);
    await relay.stop();
    const seen = calls;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(seen).toBeGreaterThanOrEqual(3);
    expect(calls).toBe(seen);
    expect(logger.events()).toContain('realtime.relay_failed');
  });
});

describe('realtimePublisher', () => {
  it("is the broker's isolated realtime channel, never its main publisher", async () => {
    const open = { value: false };
    const publishOn = vi.fn<(name: string, messages: readonly OutgoingMessage[]) => Promise<void>>(() => Promise.resolve());
    const connectedOn = vi.fn<(name: string) => boolean>(() => open.value);
    const publisher = realtimePublisher({ connectedOn, publishOn });
    expect(publisher.connected).toBe(false);
    open.value = true;
    expect(publisher.connected).toBe(true);
    await publisher.publish([]);
    expect(connectedOn).toHaveBeenCalledWith('realtime');
    expect(publishOn).toHaveBeenCalledWith('realtime', []);
  });
});
