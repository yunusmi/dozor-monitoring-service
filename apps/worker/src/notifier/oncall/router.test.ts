// T-340: the router of notifier/core/index.ts and the refusal of the fan-out. Every kind of message has exactly one handler; a notice goes
// to the sender of its channel; the fan-out refuses every message that is not an incident or a round_invalid page.
import { describe, expect, it } from 'vitest';
import type { NotifierPolicy } from '../core/audience.ts';
import type { DeliveryOutcome, MessageHandler, TakenRow } from '../core/consumer.ts';
import { fakeQuery, fakeTenant, memoryLogger } from '../core/fakes.test-support.ts';
import { FanoutHandler } from '../core/fanout.ts';
import { MessageRouter, NOTICE_SENDERS } from '../core/index.ts';
import { NO_SENDER_WAIT_MS } from '../core/params.ts';
import { incidentNotifyPayload, type Message, type Notice, oncallSwapPayload, readMessage, roundInvalidPayload } from '../core/payload.ts';
import { digestPayload, shiftReminderPayload, sloBurnPayload } from '../digest/payload.ts';

const ID = '0190a1b2-c3d4-7e5f-8a9b-000000000001';
const OTHER = '0190a1b2-c3d4-7e5f-8a9b-000000000002';
const NOW = Date.UTC(2026, 11, 9, 12);
const HOUR = 3_600_000;

const swap = oncallSwapPayload({ event: 'oncall.swap.requested', userId: OTHER, requestId: ID, scheduleId: ID, fromUserId: ID, toUserId: OTHER, startsAt: NOW + HOUR, endsAt: NOW + 2 * HOUR });
const digest = digestPayload({ date: '2026-12-09', slotAt: NOW, timezone: 'UTC', sections: [], envs: [], moreEnvs: 0, sloWarnings: [], moreSloWarnings: 0, sloSkipped: 0, sloUnavailable: false });
const reminder = shiftReminderPayload({ userId: ID, scheduleId: ID, layer: 'primary', shiftStart: NOW + 24 * HOUR, remindAt: NOW });
const burn = sloBurnPayload({ audience: 'critical_route', sloId: ID, ruleId: 'x14-1h', windowMs: HOUR, factor: 14, rate: 20, bad: 30, total: 100, bucketStart: NOW - HOUR + 60_000, at: NOW });
const notice = (channel: Notice['channel']): Notice => ({ v: 1, source: 'notice', parent: '7', key: 'k', channel, about: swap, target: { type: 'contact', userId: OTHER, contactId: ID } });

const messages: readonly Message[] = [
  { kind: 'incident', payload: incidentNotifyPayload({ incidentId: ID, envId: ID, severity: 'critical', reason: 'opened', audience: 'step0' }) },
  { kind: 'round_invalid', payload: roundInvalidPayload({ checkId: ID, envId: ID, roundAt: NOW, field: 'x' }) },
  { kind: 'oncall_swap', payload: swap },
  { kind: 'digest', payload: digest },
  { kind: 'shift_reminder', payload: reminder },
  { kind: 'slo_burn', payload: burn },
  { kind: 'notice', payload: notice('email') },
  { kind: 'notice', payload: notice('push') },
];

const row = (message: Message): TakenRow => ({ orgId: ID, id: '9', kind: 'notify', message, attempts: 0, maxAttempts: 5, createdAtMs: NOW, dueAtMs: null, nowMs: NOW });

function recorder(name: string, seen: string[]): MessageHandler {
  return {
    handle: (taken) => {
      seen.push(`${name}:${taken.message.kind}`);
      return Promise.resolve({ kind: 'sent' });
    },
  };
}

const policy: NotifierPolicy = {
  routing: { kind: 'union' },
  shiftAndQuiet: { onlyOnShiftMutesCritical: false, onlyOnShiftMutesDirectlyNamed: false, quietHoursAction: 'postpone', postponedSteps: 'spread' },
  withoutRule: 'all_verified_contacts',
  recoveryPeople: 'current_step',
};

describe('MessageRouter', () => {
  it('sends incidents and round_invalid pages to the fan-out, the person-addressed messages to the planner, a notice to its sender', async () => {
    const seen: string[] = [];
    const router = new MessageRouter({
      fanout: recorder('fanout', seen),
      planner: recorder('planner', seen),
      senders: { email: recorder('email', seen), push: recorder('push', seen), webhook: recorder('webhook', seen) },
    });
    for (const message of messages) expect(await router.handle(row(message), new AbortController().signal)).toEqual({ kind: 'sent' });
    expect(seen).toEqual([
      'fanout:incident',
      'fanout:round_invalid',
      'planner:oncall_swap',
      'planner:digest',
      'planner:shift_reminder',
      'planner:slo_burn',
      'email:notice',
      'push:notice',
    ]);
  });

  it('a notice without a sender here waits (a counted retry after the no-sender wait); a channel delivery never belongs to it', async () => {
    const seen: string[] = [];
    const router = new MessageRouter({ fanout: recorder('fanout', seen), planner: recorder('planner', seen), senders: { email: recorder('email', seen) } });
    expect(await router.handle(row({ kind: 'notice', payload: notice('telegram') }), new AbortController().signal)).toEqual({
      kind: 'retry',
      reason: 'no_sender',
      retryAfterMs: NO_SENDER_WAIT_MS,
    });
    const delivery = readMessage('notify', { v: 1, source: 'delivery', parent: '1', key: 'k', channel: 'email', event: 'critical', subject: { type: 'round_invalid', checkId: ID, envId: ID, roundAt: NOW, field: 'x' }, target: { type: 'channel', channelId: ID, address: 'a@example.test' }, cancelOnAck: false });
    if (delivery === null) throw new Error('the delivery is not readable');
    expect(await router.handle(row(delivery), new AbortController().signal)).toEqual({ kind: 'failed', reason: 'not_a_fanout' });
    expect(seen).toEqual([]);
  });

  it('passes the signal of the consumer through and returns what the handler said', async () => {
    const controller = new AbortController();
    let got: AbortSignal | null = null;
    const outcome: DeliveryOutcome = { kind: 'retry', reason: 'x' };
    const router = new MessageRouter({
      fanout: { handle: () => Promise.resolve({ kind: 'sent' }) },
      planner: {
        handle: (_row, signal) => {
          got = signal;
          return Promise.resolve(outcome);
        },
      },
      senders: {},
    });
    expect(await router.handle(row({ kind: 'digest', payload: digest }), controller.signal)).toBe(outcome);
    expect(got).toBe(controller.signal);
  });

  it('the composition writes notices for the channels that have a sender: email and push (telegram is not wired)', () => {
    expect([...NOTICE_SENDERS].sort()).toEqual(['email', 'push']);
  });
});

describe('FanoutHandler (T-340)', () => {
  it('refuses every message that is not an incident or a round_invalid page as not_a_fanout, without opening a scope', async () => {
    const { query, statements } = fakeQuery(() => NOW);
    const tenant = fakeTenant(query);
    const fanout = new FanoutHandler({ app: tenant, logger: memoryLogger(), policy, senders: new Set(['email']) });
    for (const message of messages.slice(2)) expect(await fanout.handle(row(message)), message.kind).toEqual({ kind: 'failed', reason: 'not_a_fanout' });
    expect(tenant.orgs).toEqual([]);
    expect(statements).toEqual([]);
  });
});
