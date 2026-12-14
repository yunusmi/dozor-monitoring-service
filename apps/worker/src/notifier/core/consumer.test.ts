import { decideSend } from '@dozor/core/notify';
import type { Row } from '@dozor/database/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeliveryConsumer, type DeliveryOutcome, expiredAtTake, type MessageHandler } from './consumer.ts';
import { fakeQuery, fakeSystem, memoryLogger } from './fakes.test-support.ts';
import { NO_SENDER_WAIT_MS, policyOf, SCOPE_TIMEOUT_MS, TAKE_LEASE_MS, TAKE_MARGIN_MS } from './params.ts';
import { encodeClaim } from './topology.ts';

const NOW = Date.UTC(2026, 11, 5, 12, 0, 0);
const ORG = '01890000-0000-7000-8000-000000000001';
const INCIDENT = '01890000-0000-7000-8000-000000000002';
const claim = { v: 1 as const, orgId: ORG, id: '17', claimedAt: NOW - 500, leaseUntil: NOW + 59_500 };

const delivery = {
  v: 1,
  source: 'delivery',
  parent: '3',
  key: 'k',
  channel: 'email',
  event: 'critical',
  subject: { type: 'incident', incidentId: INCIDENT, envId: INCIDENT, severity: 'critical', reason: 'opened', audience: 'step0' },
  target: { type: 'channel', channelId: INCIDENT, address: 'ops@example.test' },
  cancelOnAck: false,
};

const taken = (over: Record<string, unknown> = {}): Row => ({
  kind: 'notify',
  payload: delivery,
  attempts: 0,
  max_attempts: 5,
  created_at: new Date(NOW - 1000),
  due_at: null,
  ...over,
});

function setup(rows: Row[] | null, outcome: DeliveryOutcome | Error) {
  const writes: (readonly unknown[])[] = [];
  const { query, statements } = fakeQuery(
    () => NOW,
    (sql, values) => {
      if (sql.includes('RETURNING kind, payload')) return rows ?? [];
      if (sql.includes('RETURNING 1 AS written')) {
        writes.push(values);
        return [{ written: 1 }];
      }
      return undefined;
    },
  );
  const calls: string[] = [];
  const handler: MessageHandler = {
    handle: (row) => {
      calls.push(row.id);
      return outcome instanceof Error ? Promise.reject(outcome) : Promise.resolve(outcome);
    },
  };
  const logger = memoryLogger();
  const consumer = new DeliveryConsumer({
    system: fakeSystem(query),
    broker: { onConnect: () => undefined },
    handlers: { fanout: handler, channels: { email: handler } },
    logger,
  });
  return { consumer, writes, calls, logger, statements, query, handler };
}

// T-340: a notice of a swap request to a personal contact, on `channel`
const notice = (channel: string) => ({
  v: 1,
  source: 'notice',
  parent: '3',
  key: 'k',
  channel,
  about: {
    v: 1,
    source: 'oncall_swap',
    event: 'oncall.swap.requested',
    userId: INCIDENT,
    requestId: INCIDENT,
    scheduleId: INCIDENT,
    fromUserId: ORG,
    toUserId: INCIDENT,
    startsAt: NOW + 3_600_000,
    endsAt: NOW + 7_200_000,
  },
  target: { type: 'contact', userId: INCIDENT, contactId: ORG },
});

const state = (values: readonly unknown[]) => ({ status: values[2], attempts: values[3], nextRetryAt: values[4] });

describe('DeliveryConsumer guards', () => {
  it('a row that expired while its message waited is written expired at the take and never handled', async () => {
    const t = setup([taken({ created_at: new Date(NOW - 61 * 60_000) })], { kind: 'sent' });
    expect(await t.consumer.process(encodeClaim(claim))).toBe('expired');
    expect(t.calls).toEqual([]);
    expect(state(t.writes[0]!)).toEqual({ status: 'expired', attempts: 0, nextRetryAt: null });
  });

  it('a delivery without a sender here waits for another instance without counting an attempt', async () => {
    const t = setup([taken({ kind: 'webhook', attempts: 2, payload: { ...delivery, channel: 'webhook', target: { type: 'channel', channelId: INCIDENT } } })], { kind: 'sent' });
    expect(await t.consumer.process(encodeClaim(claim))).toBe('done');
    expect(t.calls).toEqual([]);
    expect(state(t.writes[0]!)).toEqual({ status: 'pending', attempts: 2, nextRetryAt: new Date(NOW + NO_SENDER_WAIT_MS) });
    expect(t.logger.events()).toContain('notifier.no_sender');
  });

  it('a notice (T-340) is sent by the sender of its channel, never by the fan-out', async () => {
    const t = setup([taken({ payload: notice('email') })], { kind: 'sent' });
    const fanned: string[] = [];
    const consumer = new DeliveryConsumer({
      system: fakeSystem(t.query),
      broker: { onConnect: () => undefined },
      handlers: {
        fanout: {
          handle: (row) => {
            fanned.push(row.id);
            return Promise.resolve({ kind: 'failed', reason: 'not_a_fanout' });
          },
        },
        channels: { email: t.handler },
      },
      logger: t.logger,
    });
    expect(await consumer.process(encodeClaim(claim))).toBe('done');
    expect(t.calls).toEqual(['17']);
    expect(fanned).toEqual([]);
    expect(state(t.writes[0]!)).toEqual({ status: 'sent', attempts: 1, nextRetryAt: null });
  });

  it('a notice without a sender here waits for another instance without counting an attempt, like a delivery', async () => {
    const t = setup([taken({ attempts: 2, payload: notice('telegram') })], { kind: 'sent' });
    expect(await t.consumer.process(encodeClaim(claim))).toBe('done');
    expect(t.calls).toEqual([]);
    expect(state(t.writes[0]!)).toEqual({ status: 'pending', attempts: 2, nextRetryAt: new Date(NOW + NO_SENDER_WAIT_MS) });
    expect(t.logger.lines.find((l) => l.event === 'notifier.no_sender')?.fields).toMatchObject({ kind: 'notice', channel: 'telegram' });
  });

  it('a channel test (T-333) is sent by the push sender, never by the fan-out; without one here it waits', async () => {
    const test = { v: 1, source: 'channel_test', channel: 'push', channelId: INCIDENT, userId: ORG };
    const t = setup([taken({ payload: test })], { kind: 'sent' });
    const pushed: string[] = [];
    const consumer = new DeliveryConsumer({
      system: fakeSystem(t.query),
      broker: { onConnect: () => undefined },
      handlers: {
        fanout: t.handler,
        channels: {
          push: {
            handle: (row) => {
              pushed.push(row.message.kind);
              return Promise.resolve({ kind: 'sent' });
            },
          },
        },
      },
      logger: t.logger,
    });
    expect(await consumer.process(encodeClaim(claim))).toBe('done');
    expect(pushed).toEqual(['channel_test']);
    expect(t.calls).toEqual([]);
    expect(state(t.writes[0]!)).toEqual({ status: 'sent', attempts: 1, nextRetryAt: null });

    const none = setup([taken({ payload: test })], { kind: 'sent' });
    expect(await none.consumer.process(encodeClaim(claim))).toBe('done');
    expect(none.calls).toEqual([]);
    expect(state(none.writes[0]!)).toEqual({ status: 'pending', attempts: 0, nextRetryAt: new Date(NOW + NO_SENDER_WAIT_MS) });
    expect(none.logger.lines.find((l) => l.event === 'notifier.no_sender')?.fields).toMatchObject({ kind: 'channel_test', channel: 'push' });
  });

  it('a take too short for the handler, the margin and the result write is refused', () => {
    const { query } = fakeQuery(() => NOW);
    const options = (takeLeaseMs: number) => ({
      system: fakeSystem(query),
      broker: { onConnect: () => undefined },
      logger: memoryLogger(),
      takeLeaseMs,
      handlers: { fanout: { handle: () => Promise.resolve<DeliveryOutcome>({ kind: 'sent' }) }, channels: {} },
    });
    for (const bad of [TAKE_MARGIN_MS, TAKE_MARGIN_MS + SCOPE_TIMEOUT_MS, Number.NaN, 1.5e5 + 0.5]) expect(() => new DeliveryConsumer(options(bad))).toThrow(RangeError);
    expect(() => new DeliveryConsumer(options(TAKE_MARGIN_MS + SCOPE_TIMEOUT_MS + 1))).not.toThrow();
  });
});

describe('DeliveryConsumer handler deadline (fake timers)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A consumer whose email handler is `handle`; `order` gets 'write' for every result write. */
  function deadlineSetup(handle: MessageHandler['handle']) {
    const order: string[] = [];
    const writes: (readonly unknown[])[] = [];
    const { query } = fakeQuery(
      () => NOW,
      (sql, values) => {
        if (sql.includes('RETURNING kind, payload')) return [taken()];
        if (sql.includes('RETURNING 1 AS written')) {
          order.push('write');
          writes.push(values);
          return [{ written: 1 }];
        }
        return undefined;
      },
    );
    const consumer = new DeliveryConsumer({
      system: fakeSystem(query),
      broker: { onConnect: () => undefined },
      logger: memoryLogger(),
      handlers: { fanout: { handle: () => Promise.resolve({ kind: 'failed', reason: 'not_a_fanout' }) }, channels: { email: { handle } } },
    });
    return { consumer, order, writes };
  }

  it('the signal aborts exactly TAKE_MARGIN_MS before the take lapses; the result is written after the abort, while the take holds', async () => {
    let signal: AbortSignal | null = null;
    let started: () => void = () => undefined;
    const running = new Promise<void>((resolve) => (started = resolve));
    const t = deadlineSetup((_row, given) => {
      signal = given;
      started();
      return new Promise<DeliveryOutcome>((resolve) => {
        // a consumer that never aborted would let this handler end only when the take lapses, with 'sent'
        const lapse = setTimeout(() => resolve({ kind: 'sent' }), TAKE_LEASE_MS);
        given.addEventListener(
          'abort',
          () => {
            clearTimeout(lapse);
            t.order.push('abort');
            resolve({ kind: 'retry', reason: 'aborted' });
          },
          { once: true },
        );
      });
    });
    const done = t.consumer.process(encodeClaim(claim));
    await running;
    await vi.advanceTimersByTimeAsync(TAKE_LEASE_MS - TAKE_MARGIN_MS - 1);
    expect((signal as AbortSignal | null)?.aborted).toBe(false);
    expect(t.order).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect((signal as AbortSignal | null)?.aborted).toBe(true);
    expect(await done).toBe('done');
    expect(t.order).toEqual(['abort', 'write']);
    // the outcome of the aborted handler, conditional on the take values
    expect(state(t.writes[0]!)).toEqual({ status: 'pending', attempts: 1, nextRetryAt: new Date(NOW + 30_000) });
    expect(t.writes[0]?.slice(7)).toEqual([new Date(NOW), new Date(NOW + TAKE_LEASE_MS)]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a handler that ends in time leaves no deadline timer behind and is never aborted', async () => {
    let signal: AbortSignal | null = null;
    const t = deadlineSetup((_row, given) => {
      signal = given;
      return Promise.resolve({ kind: 'sent' });
    });
    expect(await t.consumer.process(encodeClaim(claim))).toBe('done');
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(TAKE_LEASE_MS);
    expect((signal as AbortSignal | null)?.aborted).toBe(false);
    expect(t.order).toEqual(['write']);
  });
});

describe('expiry at the take (stricter than decideSend of the relay)', () => {
  it('exactly the expiry age is still handled, one millisecond more is expired', async () => {
    const alive = setup([taken({ created_at: new Date(NOW - 60 * 60_000) })], { kind: 'sent' });
    expect(await alive.consumer.process(encodeClaim(claim))).toBe('done');
    expect(alive.calls).toEqual(['17']);
    const old = setup([taken({ created_at: new Date(NOW - 60 * 60_000 - 1) })], { kind: 'sent' });
    expect(await old.consumer.process(encodeClaim(claim))).toBe('expired');
    expect(old.calls).toEqual([]);
  });

  it('the expiry counts from the due time, capped at MAX_WAIT_MS after the creation', () => {
    expect(expiredAtTake(NOW - 90 * 60_000, NOW - 30 * 60_000, NOW, 5)).toBe(false);
    // due 3 h after the creation: only MAX_WAIT_MS of it counts, the anchor is 60 min after the creation
    expect(expiredAtTake(NOW - 121 * 60_000, NOW, NOW, 5)).toBe(true);
    expect(expiredAtTake(NOW - 120 * 60_000, NOW + 60 * 60_000, NOW, 5)).toBe(false);
  });

  it('a time that is not a number is expired (fails closed)', () => {
    expect(expiredAtTake(Number.NaN, null, NOW, 5)).toBe(true);
    expect(expiredAtTake(NOW, null, Number.NaN, 5)).toBe(true);
    expect(expiredAtTake(NOW, Number.NaN, NOW, 5)).toBe(true);
  });

  it('a row the relay sent only by restartCost (wait restarted after a clock step back) is expired at the take, never sent', async () => {
    // before the claim: one attempt, its wait started 5 min "in the future" (the database clock went back) and was restarted,
    // the restarted end stored in next_retry_at is now due; 60 min 10 s old, within the expiry plus one retry delay (30 s)
    const createdAtMs = NOW - 60 * 60_000 - 10_000;
    const beforeClaim = { status: 'pending', attempts: 1, createdAtMs, dueAtMs: null, nextRetryAtMs: NOW - 1000, lastAttemptAtMs: NOW + 5 * 60_000, retryDelayMs: 30_000 } as const;
    expect(decideSend(beforeClaim, NOW, policyOf(5))).toMatchObject({ action: 'send' });
    // after the claim that trace is gone: the take counts the plain age
    const t = setup([taken({ attempts: 1, created_at: new Date(createdAtMs) })], { kind: 'sent' });
    expect(await t.consumer.process(encodeClaim(claim))).toBe('expired');
    expect(t.calls).toEqual([]);
    expect(state(t.writes[0]!)).toEqual({ status: 'expired', attempts: 1, nextRetryAt: null });
  });
});

describe('DeliveryConsumer.process', () => {
  it('takes the row only under the claim of the message, then writes sent', async () => {
    const t = setup([taken()], { kind: 'sent' });
    expect(await t.consumer.process(encodeClaim(claim))).toBe('done');
    const take = t.statements.find((s) => s.sql.includes('RETURNING kind, payload'));
    expect(take?.values).toEqual([ORG, '17', new Date(NOW), new Date(NOW + TAKE_LEASE_MS), TAKE_LEASE_MS, new Date(claim.claimedAt), new Date(claim.leaseUntil)]);
    expect(take?.sql).toContain('AND last_attempt_at = $6 AND next_retry_at = $7');
    expect(t.calls).toEqual(['17']);
    expect(state(t.writes[0]!)).toEqual({ status: 'sent', attempts: 1, nextRetryAt: null });
    // the result is written only while the take holds
    expect(t.writes[0]?.slice(7)).toEqual([new Date(NOW), new Date(NOW + TAKE_LEASE_MS)]);
  });

  it('a second copy of a message (the row is already taken or moved on) sends nothing', async () => {
    const t = setup([], { kind: 'sent' });
    expect(await t.consumer.process(encodeClaim(claim))).toBe('stale');
    expect(t.calls).toEqual([]);
    expect(t.writes).toEqual([]);
  });

  it('a body that is not a claim is dropped', async () => {
    const t = setup([taken()], { kind: 'sent' });
    expect(await t.consumer.process(Buffer.from('{"v":1}'))).toBe('invalid');
    expect(await t.consumer.process(Buffer.from('x'.repeat(5000)))).toBe('invalid');
    expect(t.calls).toEqual([]);
  });

  it('a retryable failure is pending with the backoff of core', async () => {
    const t = setup([taken()], { kind: 'retry', reason: 'mail.timeout' });
    await t.consumer.process(encodeClaim(claim));
    expect(state(t.writes[0]!)).toEqual({ status: 'pending', attempts: 1, nextRetryAt: new Date(NOW + 30_000) });
  });

  it('a mail result unknown is never retried and is logged as such', async () => {
    const t = setup([taken()], { kind: 'unknown', reason: 'mail.timeout' });
    await t.consumer.process(encodeClaim(claim));
    expect(state(t.writes[0]!)).toEqual({ status: 'failed', attempts: 1, nextRetryAt: null });
    expect(t.logger.events()).toContain('notifier.delivery_unknown');
  });

  it('a permanent failure fails; a cancelled delivery expires without counting an attempt', async () => {
    const failed = setup([taken()], { kind: 'failed', reason: 'mail.rejected' });
    await failed.consumer.process(encodeClaim(claim));
    expect(state(failed.writes[0]!)).toEqual({ status: 'failed', attempts: 1, nextRetryAt: null });
    const cancelled = setup([taken({ attempts: 2 })], { kind: 'cancelled', reason: 'incident_acknowledged' });
    await cancelled.consumer.process(encodeClaim(claim));
    expect(state(cancelled.writes[0]!)).toEqual({ status: 'expired', attempts: 2, nextRetryAt: null });
  });

  it('a handler that throws is a retryable failure, logged', async () => {
    const t = setup([taken()], new Error('boom'));
    await t.consumer.process(encodeClaim(claim));
    expect(state(t.writes[0]!).status).toBe('pending');
    expect(t.logger.events()).toContain('notifier.handler_failed');
  });

  it('a row whose payload cannot be read fails at once and its payload is not logged', async () => {
    const t = setup([taken({ payload: { v: 1, source: 'delivery', secret: 'x' } })], { kind: 'sent' });
    expect(await t.consumer.process(encodeClaim(claim))).toBe('unreadable');
    expect(t.calls).toEqual([]);
    expect(state(t.writes[0]!)).toMatchObject({ status: 'failed' });
    expect(JSON.stringify(t.logger.lines)).not.toContain('secret');
  });

  it('a row that is too old to retry expires', async () => {
    // 59 min 40 s old: the first backoff (30 s) would end after the expiry of 60 min
    const t = setup([taken({ created_at: new Date(NOW - 59 * 60_000 - 40_000) })], { kind: 'retry', reason: 'x' });
    await t.consumer.process(encodeClaim(claim));
    expect(state(t.writes[0]!).status).toBe('expired');
  });

  it('a delivery due later counts its expiry from the due time', async () => {
    const t = setup([taken({ created_at: new Date(NOW - 59 * 60_000 - 40_000), due_at: new Date(NOW - 1000) })], { kind: 'retry', reason: 'x' });
    await t.consumer.process(encodeClaim(claim));
    expect(state(t.writes[0]!).status).toBe('pending');
  });
});

describe('DeliveryConsumer and status_email rows (T-271)', () => {
  const PAGE = '01890000-0000-7000-8000-000000000003';
  const parent = { v: 1, source: 'status_update', pageId: PAGE, updateId: INCIDENT };
  const mail = { v: 1, source: 'delivery', parent: '3', pageId: PAGE, subscriberId: INCIDENT, subject: { type: 'update', updateId: INCIDENT } };

  function statusSetup(payload: unknown, handlers: { fanout?: boolean; mail?: boolean }) {
    const writes: (readonly unknown[])[] = [];
    const { query } = fakeQuery(
      () => NOW,
      (sql, values) => {
        if (sql.includes('RETURNING kind, payload')) return [taken({ kind: 'status_email', payload })];
        if (sql.includes('RETURNING 1 AS written')) {
          writes.push(values);
          return [{ written: 1 }];
        }
        return undefined;
      },
    );
    const calls: string[] = [];
    const handler = (name: string) => ({
      handle: (row: { message: { kind: string } }) => {
        calls.push(`${name}:${row.message.kind}`);
        return Promise.resolve<DeliveryOutcome>({ kind: 'sent' });
      },
    });
    const notify: MessageHandler = { handle: () => Promise.reject(new Error('a status row reached a notify handler')) };
    const consumer = new DeliveryConsumer({
      system: fakeSystem(query),
      broker: { onConnect: () => undefined },
      handlers: {
        fanout: notify,
        channels: { email: notify },
        status: { ...(handlers.fanout === true ? { fanout: handler('fanout') } : {}), ...(handlers.mail === true ? { mail: handler('mail') } : {}) },
      },
      logger: memoryLogger(),
    });
    return { consumer, writes, calls };
  }

  it('the parent goes to the status fan-out, a child to the status mail, never to the notify handlers', async () => {
    const a = statusSetup(parent, { fanout: true, mail: true });
    expect(await a.consumer.process(encodeClaim(claim))).toBe('done');
    const b = statusSetup(mail, { fanout: true, mail: true });
    expect(await b.consumer.process(encodeClaim(claim))).toBe('done');
    expect([...a.calls, ...b.calls]).toEqual(['fanout:status_update', 'mail:status_delivery']);
    expect(state(b.writes[0]!).status).toBe('sent');
  });

  it('no status mail here: the child waits for another instance, no attempt counted', async () => {
    const t = statusSetup(mail, { fanout: true });
    expect(await t.consumer.process(encodeClaim(claim))).toBe('done');
    expect(t.calls).toEqual([]);
    expect(state(t.writes[0]!)).toEqual({ status: 'pending', attempts: 0, nextRetryAt: new Date(NOW + NO_SENDER_WAIT_MS) });
  });

  it('a status_email row with a notify payload (or the other way round) is unreadable: failed at once', async () => {
    const t = statusSetup(delivery, { fanout: true, mail: true });
    expect(await t.consumer.process(encodeClaim(claim))).toBe('unreadable');
    expect(state(t.writes[0]!).status).toBe('failed');
    expect(t.calls).toEqual([]);
  });
});
