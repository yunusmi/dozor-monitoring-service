import type { Row } from '@dozor/database/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OutgoingMessage } from '../../amqp/broker.ts';
import { fakeQuery, fakeSystem, memoryLogger } from './fakes.test-support.ts';
import { CLAIM_LEASE_MS, CLOCK_SKEW_MS } from './params.ts';
import { OutboxRelay } from './relay.ts';
import { POLL_SQL } from './rows.ts';
import { decodeClaim, DELIVER_QUEUE } from './topology.ts';
import { REALTIME_CLAIM_SQL, RealtimeRelay } from '../realtime/relay.ts';

const NOW = Date.UTC(2026, 11, 5, 12, 0, 0);
const ORG = '01890000-0000-7000-8000-000000000001';
const MIN = 60_000;

const row = (over: Record<string, unknown> = {}): Row => ({
  org_id: ORG,
  id: '17',
  kind: 'notify',
  status: 'pending',
  attempts: 0,
  max_attempts: 5,
  created_at: new Date(NOW - 1000),
  due_at: null,
  next_retry_at: null,
  last_attempt_at: null,
  retry_delay_ms: null,
  ...over,
});

function setup(rows: Row[], options: { connected?: boolean; publish?: (m: readonly OutgoingMessage[]) => Promise<void> } = {}) {
  const { query, statements } = fakeQuery(() => NOW, (sql) => (sql === POLL_SQL ? rows : undefined));
  const published: OutgoingMessage[] = [];
  const logger = memoryLogger();
  const relay = new OutboxRelay({
    system: fakeSystem(query),
    broker: {
      connected: options.connected ?? true,
      publish: options.publish ?? ((messages) => (published.push(...messages), Promise.resolve())),
    },
    logger,
  });
  const updates = () => statements.filter((s) => s.sql.startsWith('UPDATE'));
  return { relay, statements, updates, published, logger };
}

describe('OutboxRelay.tick', () => {
  it('polls with the exact predicate, now of the database and now + skew', async () => {
    const t = setup([]);
    await t.relay.tick();
    const poll = t.statements.find((s) => s.sql === POLL_SQL);
    expect(poll?.values).toEqual([new Date(NOW), new Date(NOW + CLOCK_SKEW_MS), 100]);
    expect(POLL_SQL).toContain("status = 'pending'");
    expect(POLL_SQL).toContain('next_retry_at IS NULL OR next_retry_at <= $1 OR created_at > $2 OR last_attempt_at > $2');
    expect(POLL_SQL).toContain('FOR NO KEY UPDATE SKIP LOCKED');
    // the clock of the process is never asked: SELECT now() comes first
    expect(t.statements[0]?.sql).toBe('SELECT now() AS now');
  });

  it('a new row is claimed (a wait of the claim lease, no attempt counted) and published with its claim', async () => {
    const t = setup([row()]);
    const report = await t.relay.tick();
    expect(report.published).toBe(1);
    expect(t.updates()).toHaveLength(1);
    expect(t.updates()[0]?.values).toEqual([ORG, '17', new Date(NOW), new Date(NOW + CLAIM_LEASE_MS), CLAIM_LEASE_MS]);
    expect(t.published[0]?.routingKey).toBe(DELIVER_QUEUE);
    expect(t.published[0]?.exchange).toBe('');
    expect(decodeClaim(t.published[0]!.body)).toEqual({ v: 1, orgId: ORG, id: '17', claimedAt: NOW, leaseUntil: NOW + CLAIM_LEASE_MS });
  });

  it('an expired row is marked expired and never published', async () => {
    const t = setup([row({ created_at: new Date(NOW - 61 * MIN) })]);
    const report = await t.relay.tick();
    expect(report).toMatchObject({ expired: 1, published: 0 });
    expect(t.updates().map((s) => s.values)).toEqual([[ORG, '17', 'expired']]);
    expect(t.published).toEqual([]);
  });

  it('a row out of attempts fails', async () => {
    const t = setup([row({ attempts: 3, max_attempts: 3, last_attempt_at: new Date(NOW - MIN), retry_delay_ms: '30000' })]);
    expect((await t.relay.tick()).failed).toBe(1);
    expect(t.updates().map((s) => s.values)).toEqual([[ORG, '17', 'failed']]);
  });

  it('a wait after a clock step back stores its end, and the problem is logged', async () => {
    // the last attempt was written by a clock one hour ahead; the wait restarts once from now and its end must be stored
    const last = NOW + 60 * MIN;
    const t = setup([row({ attempts: 1, last_attempt_at: new Date(last), retry_delay_ms: '30000', next_retry_at: new Date(last + 30_000) })]);
    const report = await t.relay.tick();
    expect(report).toMatchObject({ waiting: 1, stored: 1, published: 0 });
    expect(t.updates().map((s) => s.values)).toEqual([[ORG, '17', new Date(NOW + 30_000)]]);
    const problems = t.logger.lines.find((l) => l.event === 'notifier.outbox_problems');
    expect(problems?.fields['problems']).toContain('outbox.clock_jumped');
  });

  it('a stored end that is due is sent: the wait of a clock step back ends', async () => {
    const last = NOW + 60 * MIN;
    const t = setup([row({ attempts: 1, last_attempt_at: new Date(last), retry_delay_ms: '30000', next_retry_at: new Date(NOW - 1) })]);
    expect((await t.relay.tick()).published).toBe(1);
  });

  it('problems of a row are always logged, also when it is sent', async () => {
    const t = setup([row({ created_at: new Date(NOW + 10 * MIN) })]);
    await t.relay.tick();
    expect(t.logger.lines.find((l) => l.event === 'notifier.outbox_problems')?.fields['problems']).toEqual(['outbox.created_in_future']);
    expect(t.published).toHaveLength(1);
  });

  it('while the broker is down nothing is claimed', async () => {
    const t = setup([row()], { connected: false });
    expect((await t.relay.tick()).published).toBe(0);
    expect(t.updates()).toEqual([]);
  });

  it('a failed publish leaves the claim: the row is published again when it runs out', async () => {
    const t = setup([row()], { publish: () => Promise.reject(new Error('nacked')) });
    expect((await t.relay.tick()).published).toBe(0);
    expect(t.updates()).toHaveLength(1);
    expect(t.logger.events()).toContain('notifier.publish_failed');
  });

  it('an unknown status is logged and left alone', async () => {
    const t = setup([row({ status: 'weird' })]);
    expect((await t.relay.tick()).skipped).toBe(1);
    expect(t.updates()).toEqual([]);
  });

  it('never polls realtime rows (T-287): they have their own claim, a burst of them cannot fill the batch of pages', () => {
    expect(POLL_SQL).toContain("status = 'pending' AND kind <> 'realtime'");
  });
});

describe('OutboxRelay and its realtime relay (T-287)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('runs a realtime relay beside it by default, none with realtime: false', () => {
    const base = { system: fakeSystem(fakeQuery(() => NOW).query), broker: { connected: true, publish: () => Promise.resolve() }, logger: memoryLogger() };
    expect(new OutboxRelay(base).realtime).toBeInstanceOf(RealtimeRelay);
    expect(new OutboxRelay({ ...base, realtime: false }).realtime).toBeNull();
  });

  it('starts and stops the realtime relay with it; tick() stays the notify pass only', async () => {
    const { query, statements } = fakeQuery(() => NOW);
    const relay = new OutboxRelay({ system: fakeSystem(query), broker: { connected: true, publish: () => Promise.resolve() }, logger: memoryLogger(), tickMs: 60_000, realtime: { tickMs: 60_000 } });
    await relay.tick();
    expect(statements.some((s) => s.sql === REALTIME_CLAIM_SQL)).toBe(false);
    vi.useFakeTimers();
    relay.start();
    // Both first ticks are due at once (setTimeout 0); the next ones only after 60 s, which the fake clock never reaches.
    await vi.advanceTimersByTimeAsync(0);
    await relay.stop();
    expect(statements.filter((s) => s.sql === REALTIME_CLAIM_SQL)).toHaveLength(1);
    expect(statements.filter((s) => s.sql === POLL_SQL)).toHaveLength(2);
  });
});
