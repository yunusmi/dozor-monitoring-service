// The notifier against the dev stand (slot DOZOR_IT_SLOT, e.g. t052): outbox rows written by dozor_app, the relay and the consumer
// on dozor_system and the RabbitMQ vhost of the slot. Two instances never send a row twice, an expired row is never sent, the wait
// after a clock step back ends, a message the broker lost is published again, and an incident of the engine becomes one mail per
// address. The senders are fakes (no SMTP, no HTTP); everything else is real.
// T-340: the person-addressed messages (swap notices, among them the expiry rows of the T-260 sweep, the digest, the shift reminder and the
// SLO burn alert) go through the router to the planner and become one mail each, in the recipient's language; a stale swap notice and an
// unknown source send nothing.
// T-326: the language of a recipient as the senders read it (loadUserLocale, and the push sender's membership row): the stored value of
// a member, in the scope of their company only.
import type { MailMessage } from '@dozor/mailer/mailer';
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Broker, type OutgoingMessage } from '../../amqp/broker.ts';
import { IncidentEngine } from '../../incidents/engine.ts';
import {
  AMQP_URL,
  type App,
  appDatabase,
  broker,
  type Company,
  createCompany,
  removeAllChecks,
  type System,
  systemDatabase,
  waitFor,
  withAmqp,
} from '../../integration/support.ts';
import type { RunJob } from '../../jobs/job.ts';
import { describeError, silentLogger } from '../../logger.ts';
import { ResultWriter } from '../../results/writer.ts';
import type { RunResult } from '../../runner/runner.ts';
import { runKey } from '../../schedule/slots.ts';
import { expireDue } from '../../oncall/expiry.ts';
import { digestPayload, shiftReminderPayload, sloBurnPayload } from '../digest/payload.ts';
import { EmailSender } from '../email/email.ts';
import { INTERIM_PERSON_NOTICE_POLICY } from '../oncall/params.ts';
import { PersonNoticePlanner } from '../oncall/planner.ts';
import type { NotifierPolicy } from './audience.ts';
import { DeliveryConsumer, type MessageHandler, type TakenRow } from './consumer.ts';
import { memoryLogger } from './fakes.test-support.ts';
import { loadPushIncident, PushSender } from '../push/sender.ts';
import { FanoutHandler } from './fanout.ts';
import { MessageRouter } from './index.ts';
import { LAST_FAILURE_LOOKBACK_S, loadIncident, loadUserLocale } from './load.ts';
import { type Delivery, oncallSwapPayload } from './payload.ts';
import { OutboxRelay } from './relay.ts';
import type { Query, SystemRunner } from './rows.ts';
import { assertNotifierTopology, DELIVER_QUEUE } from './topology.ts';

let app: App;
let system: System;

beforeAll(() => {
  app = appDatabase();
  system = systemDatabase();
});

/** Each test starts alone: rows of earlier tests and runs in this slot are final, the delivery queue is empty. */
async function reset(): Promise<void> {
  await system.system(async ({ query }) => query("UPDATE outbox SET status = 'expired' WHERE status = 'pending'"));
  await withAmqp(async (model) => {
    const channel = await model.createChannel();
    await assertNotifierTopology(channel);
    await channel.purgeQueue(DELIVER_QUEUE);
    await channel.close();
  });
}

afterAll(async () => {
  await app.close();
  await system.close();
});

const policy: NotifierPolicy = {
  routing: { kind: 'union' },
  shiftAndQuiet: { onlyOnShiftMutesCritical: false, onlyOnShiftMutesDirectlyNamed: false, quietHoursAction: 'postpone', postponedSteps: 'spread' },
  withoutRule: 'all_verified_contacts',
  recoveryPeople: 'current_step',
  recoveryWithoutChoice: 'deliver',
};

/** Counts every send per outbox id. */
function countingSender(delayMs = 0): MessageHandler & { readonly sends: Map<string, number> } {
  const sends = new Map<string, number>();
  return {
    sends,
    async handle(row) {
      sends.set(row.id, (sends.get(row.id) ?? 0) + 1);
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      return { kind: 'sent' };
    },
  };
}

/** The scope of dozor_system with `now()` moved by `offsetMs`: the relay sees a later time of the database. */
function shifted(offsetMs: number): SystemRunner {
  return {
    system: (fn, options) =>
      system.system(async ({ query }) => {
        const moved: Query = async (sql, values) => {
          const rows = await query(sql, values);
          if (sql !== 'SELECT now() AS now') return rows;
          const now = rows[0]?.['now'];
          return [{ now: new Date((now instanceof Date ? now.getTime() : Number.NaN) + offsetMs) }];
        };
        return fn({ query: moved });
      }, options),
  };
}

interface Instance {
  readonly broker: Broker;
  readonly relay: OutboxRelay;
  readonly consumer: DeliveryConsumer;
  readonly logger: ReturnType<typeof memoryLogger>;
  stop(): Promise<void>;
}

interface InstanceOptions {
  readonly email?: MessageHandler;
  readonly fanout?: MessageHandler;
  readonly claimLeaseMs?: number;
  /** Wraps the publish of the broker (a broker that loses messages). */
  readonly publish?: (real: (messages: readonly OutgoingMessage[]) => Promise<void>, messages: readonly OutgoingMessage[]) => Promise<void>;
  readonly system?: SystemRunner;
  readonly start?: boolean;
  /** How long a publish waits for its confirms (the production default 5 s when not given). */
  readonly confirmTimeoutMs?: number;
}

/** The memory logger with the code of each logged error among the fields: a failure assertion says what failed. */
function codedLogger(): ReturnType<typeof memoryLogger> {
  const inner = memoryLogger();
  return { ...inner, error: (event, error, fields = {}) => inner.error(event, error, { ...fields, code: describeError(error)['code'] }) };
}

async function instance(name: string, options: InstanceOptions): Promise<Instance> {
  const b =
    options.confirmTimeoutMs === undefined
      ? broker(name)
      : new Broker({ url: AMQP_URL, logger: silentLogger, connectionName: name, backoff: { initialMs: 50, maxMs: 500, factor: 2 }, confirmTimeoutMs: options.confirmTimeoutMs });
  const logger = codedLogger();
  const fail: MessageHandler = { handle: () => Promise.resolve({ kind: 'failed', reason: 'no_handler' }) };
  const consumer = new DeliveryConsumer({
    system,
    broker: b,
    logger,
    handlers: { fanout: options.fanout ?? fail, channels: options.email === undefined ? {} : { email: options.email } },
  });
  await b.start();
  await waitFor(() => Promise.resolve(consumer.subscribed), 10_000, 'the consumer to subscribe');
  const wrap = options.publish;
  const relay = new OutboxRelay({
    system: options.system ?? system,
    broker: {
      get connected() {
        return b.connected;
      },
      publish: (messages) => (wrap === undefined ? b.publish(messages) : wrap((m) => b.publish(m), messages)),
    },
    logger,
    tickMs: 50,
    ...(options.claimLeaseMs === undefined ? {} : { claimLeaseMs: options.claimLeaseMs }),
  });
  if (options.start !== false) relay.start();
  return {
    broker: b,
    relay,
    consumer,
    logger,
    async stop() {
      await relay.stop();
      await consumer.stop(2_000);
      await b.close();
    },
  };
}

const delivery = (orgId: string, n: number) => ({
  v: 1,
  source: 'delivery',
  parent: '1',
  key: `it:${n}`,
  channel: 'email',
  event: 'critical',
  subject: { type: 'incident', incidentId: orgId, envId: orgId, severity: 'critical', reason: 'opened', audience: 'step0' },
  target: { type: 'channel', channelId: orgId, address: `n${n}@example.test` },
  cancelOnAck: false,
});

/** Inserts `count` delivery rows as the product does (dozor_app, only the columns it may write). */
async function insertDeliveries(c: Company, count: number): Promise<string[]> {
  return app.tenant(c.orgId, async ({ query }) => {
    const ids: string[] = [];
    for (let n = 0; n < count; n += 1) {
      const rows = await query("INSERT INTO outbox (org_id, kind, payload) VALUES ($1, 'notify', $2::jsonb) RETURNING id", [c.orgId, JSON.stringify(delivery(c.orgId, n))]);
      ids.push(String(rows[0]?.['id']));
    }
    return ids;
  });
}

const statusOf = async (c: Company, ids: readonly string[]): Promise<Map<string, string>> => {
  const rows = await app.tenant(c.orgId, async ({ query }) => query('SELECT id, status FROM outbox WHERE id = ANY ($1::bigint[])', [ids]));
  return new Map(rows.map((row) => [String(row['id']), String(row['status'])]));
};

/** Why a wait timed out: the statuses of the rows and the events the instances logged (codes and keys only). */
async function diagnose(c: Company, ids: readonly string[], instances: readonly Instance[]): Promise<string> {
  const statuses = new Map<string, number>();
  for (const status of (await statusOf(c, ids)).values()) statuses.set(status, (statuses.get(status) ?? 0) + 1);
  const events = new Map<string, number>();
  for (const i of instances) for (const event of i.logger.events()) events.set(event, (events.get(event) ?? 0) + 1);
  const first = instances.flatMap((i) => i.logger.lines.filter((line) => line.level !== 'info' || line.event === 'notifier.published')).slice(0, 8);
  const pending = await system.system(async ({ query }) =>
    query("SELECT id, now() AS now, attempts, last_attempt_at, next_retry_at, retry_delay_ms FROM outbox WHERE org_id = $1 AND status = 'pending' ORDER BY id LIMIT 3", [c.orgId]),
  );
  return JSON.stringify({ statuses: [...statuses], events: [...events], first, pending });
}

async function settle(
  what: string,
  condition: () => Promise<boolean>,
  c: Company,
  ids: readonly string[],
  instances: readonly Instance[],
  timeoutMs = 20_000,
): Promise<void> {
  try {
    await waitFor(condition, timeoutMs, what);
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : 'timeout'}: ${await diagnose(c, ids, instances)}`);
  }
}

const allIn = async (c: Company, ids: readonly string[], status: string): Promise<boolean> =>
  [...(await statusOf(c, ids)).values()].filter((s) => s === status).length === ids.length;

describe('notifier', () => {
  beforeEach(reset);

  it('two instances and every message published twice: every row is sent exactly once', async () => {
    const c = await createCompany(app, 0);
    const sender = countingSender(5);
    // Each batch goes out twice (a duplicate of the broker): both instances consume copies of the same claims. The claim is shorter
    // than in production (60 s) but longer than a pass of the relay on the dev stand (100 claims take about 1.5 s): a claim shorter
    // than the pass lapses before its publish (logged as notifier.claims_lapsed, claimed again later).
    const twice = (real: (messages: readonly OutgoingMessage[]) => Promise<void>, messages: readonly OutgoingMessage[]) => real([...messages, ...messages]);
    // 240 persistent messages per pass: a loaded machine can hold their confirms for seconds (T-278), so the publish waits up to 15 s
    // (claims that lapse meanwhile are claimed again, which this test allows) and the rows get 45 s to settle.
    const a = await instance('notifier-it-a', { email: sender, claimLeaseMs: 10_000, publish: twice, confirmTimeoutMs: 15_000 });
    const b = await instance('notifier-it-b', { email: sender, claimLeaseMs: 10_000, publish: twice, confirmTimeoutMs: 15_000 });
    try {
      const ids = await insertDeliveries(c, 120);
      await settle('every row to be sent', () => allIn(c, ids, 'sent'), c, ids, [a, b], 45_000);
      expect([...sender.sends.keys()].sort()).toEqual([...ids].sort());
      expect([...sender.sends.entries()].filter(([, count]) => count !== 1)).toEqual([]);
      const failures = ['notifier.relay_failed', 'notifier.handler_failed', 'notifier.take_failed'];
      for (const logger of [a.logger, b.logger]) {
        expect(logger.lines.filter((line) => failures.includes(line.event)).map((line) => `${line.event}:${String(line.fields['code'])}`)).toEqual([]);
      }
    } finally {
      await a.stop();
      await b.stop();
    }
  });

  it('a row past its expiry is marked expired and never sent', async () => {
    const c = await createCompany(app, 0);
    const sender = countingSender();
    // the relay sees the database two hours later: the new row is past the expiry of 60 minutes
    const later = await instance('notifier-it-expiry', { email: sender, system: shifted(2 * 3_600_000), start: false });
    try {
      const ids = await insertDeliveries(c, 1);
      const report = await later.relay.tick();
      expect(report.expired).toBeGreaterThanOrEqual(1);
      expect(await statusOf(c, ids)).toEqual(new Map([[ids[0], 'expired']]));
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(sender.sends.size).toBe(0);
      expect(later.logger.events()).toContain('notifier.expired');
    } finally {
      await later.stop();
    }
  });

  it('a wait after a clock step back stores its end and ends', async () => {
    const c = await createCompany(app, 0);
    const [id] = await insertDeliveries(c, 1);
    // the first attempt was written by a clock one hour ahead of the database
    await system.system(async ({ query }) =>
      query(
        `UPDATE outbox SET attempts = 1, retry_delay_ms = 1500, last_attempt_at = now() + interval '1 hour',
                next_retry_at = now() + interval '1 hour' + interval '1500 milliseconds'
          WHERE org_id = $1 AND id = $2`,
        [c.orgId, id],
      ),
    );
    const sender = countingSender();
    const n = await instance('notifier-it-clock', { email: sender, start: false });
    try {
      const first = await n.relay.tick();
      expect(first).toMatchObject({ stored: 1, published: 0 });
      const [stored] = await system.system(async ({ query }) =>
        query("SELECT next_retry_at < now() + interval '1 minute' AS near FROM outbox WHERE org_id = $1 AND id = $2", [c.orgId, id]),
      );
      expect(stored?.['near']).toBe(true);
      expect(JSON.stringify(n.logger.lines.filter((line) => line.event === 'notifier.outbox_problems'))).toContain('outbox.clock_jumped');
      n.relay.start();
      await settle('the row to be sent after the stored end', () => allIn(c, [id!], 'sent'), c, [id!], [n]);
      expect(sender.sends.get(id!)).toBe(1);
    } finally {
      await n.stop();
    }
  });

  it('a message the broker lost after its confirm is published again when the claim runs out: nothing is lost', async () => {
    const c = await createCompany(app, 0);
    const sender = countingSender();
    let dropped = 0;
    const lossy = await instance('notifier-it-lossy', {
      email: sender,
      claimLeaseMs: 400,
      publish: (real, messages) => {
        if (dropped < 2) {
          dropped += 1;
          return Promise.resolve(); // "confirmed", gone
        }
        return real(messages);
      },
    });
    try {
      const [id] = await insertDeliveries(c, 1);
      await settle('the lost row to be sent', () => allIn(c, [id!], 'sent'), c, [id!], [lossy]);
      expect(dropped).toBe(2);
      expect(sender.sends.get(id!)).toBe(1);
    } finally {
      await lossy.stop();
    }
  });
});

// ---- an incident of the engine becomes one mail per address of the routed channel ----

const INTERVAL_MS = 30_000;
const fail: RunResult = { outcome: 'fail', latencyMs: 12, status: 503, error: 'HTTP 503', payload: null };

function jobOf(c: Company, checkId: string, location: 'fra' | 'hel', slotAt: number): RunJob {
  return {
    v: 1,
    key: runKey(c.orgId, checkId, c.envId, location, slotAt),
    orgId: c.orgId,
    checkId,
    envId: c.envId,
    location,
    kind: 'http',
    slotAt,
    expiresAt: slotAt + INTERVAL_MS,
    timeoutMs: 2_000,
  };
}

describe('notifier and the incident engine', () => {
  beforeEach(async () => {
    await reset();
    await removeAllChecks(app, system);
  });

  it('the notify row of an opened incident fans out to the routed email channel and every address gets its own mail', async () => {
    const c = await createCompany(app, 1);
    const check = c.checkIds[0]!;
    const channelId = uuidv7();
    await app.tenant(c.orgId, async ({ query }) => {
      await query('INSERT INTO check_due (org_id, check_id, due_at) VALUES ($1, $2, $3)', [c.orgId, check, new Date(Date.now() + 3_600_000)]);
      await query("INSERT INTO notification_channels (org_id, id, type, name, config) VALUES ($1, $2, 'email', 'Ops', $3::jsonb)", [
        c.orgId,
        channelId,
        JSON.stringify({ addresses: ['ops@example.test', 'cto@example.test'] }),
      ]);
      await query("INSERT INTO routes (org_id, event, channel_id) VALUES ($1, 'critical', $2)", [c.orgId, channelId]);
    });
    // two failing rounds: the flapping guard lets the incident open, the engine writes the notify row in its transaction
    const base = Math.floor((Date.now() - 3_600_000) / INTERVAL_MS) * INTERVAL_MS;
    let clock = 0;
    const writer = new ResultWriter(app, { engine: new IncidentEngine({ logger: silentLogger }), now: () => clock });
    for (const n of [0, 1]) {
      const at = base + n * INTERVAL_MS;
      clock = at + 1_000;
      for (const location of ['fra', 'hel'] as const) await writer.write(jobOf(c, check, location, at), fail, new Date(at + 100));
    }
    const parents = await app.tenant(c.orgId, async ({ query }) => query("SELECT id FROM outbox WHERE kind = 'notify' ORDER BY id"));
    expect(parents).toHaveLength(1);

    const sent: MailMessage[] = [];
    const logger = memoryLogger();
    const email = new EmailSender({
      app,
      logger,
      messageIdDomain: 'notify.dozor.example',
      mailer: {
        send: (message) => {
          sent.push(message);
          return Promise.resolve({ status: 'sent', messageId: message.messageId ?? '', kind: 'notification' });
        },
      },
    });
    const n = await instance('notifier-it-fanout', { email, fanout: new FanoutHandler({ app, logger, policy, senders: new Set(['email']) }) });
    try {
      // not the realtime rows of the results: a worker's realtime relay drains them, never this OutboxRelay (T-287)
      const rows = async () => app.tenant(c.orgId, async ({ query }) => query("SELECT id, status, payload FROM outbox WHERE kind <> 'realtime' ORDER BY id"));
      await waitFor(async () => {
        const all = await rows();
        return all.length === 3 && all.every((row) => row['status'] === 'sent');
      }, 20_000, 'the incident and its two mails to be sent').catch(async (error: unknown) => {
        const seen = (await rows()).map((row): unknown[] => {
          const source: unknown = row['payload'] !== null && typeof row['payload'] === 'object' ? Reflect.get(row['payload'], 'source') : null;
          return [row['status'], source];
        });
        throw new Error(`${error instanceof Error ? error.message : 'timeout'}: ${JSON.stringify({ seen, events: [...logger.events(), ...n.logger.events()], lines: [...logger.lines, ...n.logger.lines].filter((l) => l.level !== 'info').slice(0, 5) })}`);
      });
      expect(sent.map((m) => m.to).sort()).toEqual(['cto@example.test', 'ops@example.test']);
      expect(new Set(sent.map((m) => m.messageId)).size).toBe(2);
      // T-557: the subject says what happened (no incident number); the text part carries the facts
      for (const m of sent) expect(m.subject).toBe('Не отвечает: gateway, Production');
      const children = (await rows()).slice(1).map((row) => row['payload']);
      expect(children).toEqual([
        expect.objectContaining({ source: 'delivery', parent: String(parents[0]?.['id']), channel: 'email' }),
        expect.objectContaining({ source: 'delivery', parent: String(parents[0]?.['id']), channel: 'email' }),
      ]);
      // the log carries keys and codes only: no address, no title
      expect(JSON.stringify(logger.lines)).not.toMatch(/example\.test|gateway/);
    } finally {
      await n.stop();
    }
  });
});

// ---- person-addressed deliveries (T-340) ----

describe('notifier and the person-addressed messages (T-340)', () => {
  beforeEach(reset);

  const HOUR = 3_600_000;

  async function person(c: Company, name: string, locale: 'ru' | 'en', timeZone: string, address: string): Promise<string> {
    const userId = uuidv7();
    await app.tenant(c.orgId, { userId }, async ({ query }) => {
      await query('INSERT INTO users (id, email, name, locale, timezone) VALUES ($1, $2, $3, $4, $5)', [userId, `${userId}@example.invalid`, name, locale, timeZone]);
      await query("INSERT INTO memberships (org_id, user_id, role, scope_kind, env_scope) VALUES ($1, $2, 'engineer', 'all', '{}')", [c.orgId, userId]);
      await query("INSERT INTO user_contacts (user_id, id, type, value, verified_at) VALUES ($1, $2, 'email', $3, now())", [userId, uuidv7(), address]);
    });
    return userId;
  }

  it('swap notices (with the expiry rows of the sweep), digest, reminder and burn alert: one mail each, by recipient and language', async () => {
    const c = await createCompany(app, 0);
    const anna = await person(c, 'Anna', 'ru', 'Europe/Moscow', 'anna@example.test');
    const boris = await person(c, 'Boris', 'en', 'UTC', 'boris@example.test');
    const scheduleId = uuidv7();
    const sloId = uuidv7();
    const channelId = uuidv7();
    const now = Date.now();
    await app.tenant(c.orgId, async ({ query }) => {
      await query(
        `INSERT INTO schedules (org_id, id, name, timezone, handoff_dow, handoff_time, anchor_date, same_person_both_layers)
         VALUES ($1, $2, 'Backend', 'Europe/Berlin', 1, '10:00', '2026-11-30', false)`,
        [c.orgId, scheduleId],
      );
      await query(
        `INSERT INTO schedule_layers (org_id, id, schedule_id, kind, rotation_days, members, offset_days, restrictions)
         VALUES ($1, $2, $3, 'primary', 7, $4, 0, '[]'::jsonb)`,
        [c.orgId, uuidv7(), scheduleId, [anna, boris]],
      );
      await query("INSERT INTO slos (org_id, id, name, service_ids, sli, target, window_days) VALUES ($1, $2, 'API availability', $3::uuid[], $4::jsonb, 99.5, 30)", [
        c.orgId,
        sloId,
        [c.serviceId],
        JSON.stringify({ kind: 'availability', check_ids: [uuidv7()] }),
      ]);
      await query("INSERT INTO notification_channels (org_id, id, type, name, config) VALUES ($1, $2, 'email', 'Ops', $3::jsonb)", [
        c.orgId,
        channelId,
        JSON.stringify({ addresses: ['ops@example.test'] }),
      ]);
      await query("INSERT INTO routes (org_id, event, channel_id) VALUES ($1, 'digest', $2), ($1, 'critical', $2)", [c.orgId, channelId]);
      // two requests of Anna to Boris whose shift has started: one a minute ago, one two hours ago (a worker that was down)
      await query(
        `INSERT INTO swap_requests (org_id, id, schedule_id, from_user_id, to_user_id, starts_at, ends_at)
         VALUES ($1, $2, $3, $4, $5, now() - interval '1 minute', now() + interval '1 day'),
                ($1, $6, $3, $4, $5, now() - interval '2 hours', now() + interval '1 hour')`,
        [c.orgId, uuidv7(), scheduleId, anna, boris, uuidv7()],
      );
    });
    // the sweep of T-260 expires both and writes one notice each (to Anna, who asked)
    const swept = await app.tenant(c.orgId, ({ query }) => expireDue(query, c.orgId, 10, silentLogger));
    expect(swept).toMatchObject({ expired: 2, notices: 2 });
    const parents = [
      oncallSwapPayload({ event: 'oncall.swap.requested', userId: boris, requestId: uuidv7(), scheduleId, fromUserId: anna, toUserId: boris, startsAt: now + 24 * HOUR, endsAt: now + 48 * HOUR }),
      digestPayload({ date: '2026-12-09', slotAt: now, timezone: 'Europe/Berlin', sections: [], envs: [], moreEnvs: 0, sloWarnings: [], moreSloWarnings: 0, sloSkipped: 0, sloUnavailable: false }),
      shiftReminderPayload({ userId: boris, scheduleId, layer: 'primary', shiftStart: now + 24 * HOUR, remindAt: now }),
      sloBurnPayload({ audience: 'critical_route', sloId, ruleId: 'x14-1h', windowMs: HOUR, factor: 14, rate: 20, bad: 30, total: 100, bucketStart: Math.floor(now / HOUR) * HOUR, at: Math.floor(now / 60_000) * 60_000 }),
      // a source nobody knows: fails closed
      { v: 1, source: 'oncall_swap_v2', userId: boris },
    ];
    await app.tenant(c.orgId, async ({ query }) => {
      for (const payload of parents) await query("INSERT INTO outbox (org_id, kind, payload) VALUES ($1, 'notify', $2::jsonb)", [c.orgId, JSON.stringify(payload)]);
    });

    const sent: MailMessage[] = [];
    const logger = memoryLogger();
    const email = new EmailSender({
      app,
      logger,
      messageIdDomain: 'notify.dozor.example',
      mailer: {
        send: (message) => {
          sent.push(message);
          return Promise.resolve({ status: 'sent', messageId: message.messageId ?? '', kind: 'notification' });
        },
      },
    });
    const router = new MessageRouter({
      fanout: new FanoutHandler({ app, logger, policy, senders: new Set(['email']) }),
      planner: new PersonNoticePlanner({ app, logger, policy, notices: INTERIM_PERSON_NOTICE_POLICY, channels: new Set(['email']) }),
    });
    const n = await instance('notifier-it-person', { email, fanout: router });
    const rows = async () => app.tenant(c.orgId, async ({ query }) => query("SELECT id, status, payload FROM outbox WHERE kind <> 'realtime' ORDER BY id"));
    try {
      // 7 parents and 5 notices, none pending
      await waitFor(async () => {
        const all = await rows();
        return all.length === 12 && all.every((row) => row['status'] !== 'pending');
      }, 20_000, 'the person-addressed rows and their notices to be done').catch(async (error: unknown) => {
        const seen = (await rows()).map((row): unknown[] => [row['status'], row['payload'] !== null && typeof row['payload'] === 'object' ? (Reflect.get(row['payload'], 'source') as unknown) : null]);
        throw new Error(`${error instanceof Error ? error.message : 'timeout'}: ${JSON.stringify({ seen, events: [...logger.events(), ...n.logger.events()] })}`);
      });
      const by = (to: string) => sent.filter((m) => m.to === to).map((m) => m.subject).sort();
      expect(by('boris@example.test')).toEqual([expect.stringMatching(/^Reminder: your on-call shift starts /), 'Shift swap request from Anna']);
      // only the request of a minute ago: the one of two hours ago is past the window of owner question m3
      expect(by('anna@example.test')).toEqual(['Запрос на обмен сменой истёк: смена началась, Boris не ответил(а)']);
      expect(by('ops@example.test')).toEqual([expect.stringMatching(/^Critical: SLO «API availability» — бюджет ошибок сгорает ×20 за 1 ч$/), 'Дайджест Dozor за 09.12.2026']);
      expect(sent).toHaveLength(5);
      expect(new Set(sent.map((m) => m.messageId)).size).toBe(5);

      const all = await rows();
      const status = (source: string) => all.filter((row) => row['payload'] !== null && typeof row['payload'] === 'object' && Reflect.get(row['payload'], 'source') === source).map((row) => row['status']);
      expect(status('notice')).toEqual(['sent', 'sent', 'sent', 'sent', 'sent']);
      expect(status('oncall_swap').sort()).toEqual(['expired', 'sent', 'sent']);
      expect(status('oncall_swap_v2')).toEqual(['failed']);
      expect([...status('digest'), ...status('shift_reminder'), ...status('slo_burn')]).toEqual(['sent', 'sent', 'sent']);
      expect(logger.events()).toContain('notifier.swap_notice_stale');
      expect(n.logger.events()).toContain('notifier.message_unreadable');
      // the log carries keys and codes only: no address, no name
      expect(JSON.stringify([...logger.lines, ...n.logger.lines])).not.toMatch(/example\.test|Anna|Boris|Backend/);
    } finally {
      await n.stop();
    }
  });
});

// ---- T-335: a layer member who left the company is on vacation and the next member covers, as in the escalation and GET /me/shift ----

describe('notifier and members who left (T-335)', () => {
  beforeEach(reset);

  /** A member with a verified email and an only-on-shift rule for warnings (the scope of the user who joins and writes his rules). */
  async function onShiftMember(c: Company, role: string): Promise<string> {
    const userId = uuidv7();
    await app.tenant(c.orgId, { userId }, async ({ query }) => {
      await query("INSERT INTO users (id, email, locale, timezone) VALUES ($1, $2, 'en', 'UTC')", [userId, `${userId}@example.invalid`]);
      await query("INSERT INTO memberships (org_id, user_id, role, scope_kind, env_scope) VALUES ($1, $2, $3, 'all', '{}')", [c.orgId, userId, role]);
      await query("INSERT INTO user_contacts (user_id, id, type, value, verified_at) VALUES ($1, $2, 'email', $3, now())", [userId, uuidv7(), `${role}-${userId}@example.test`]);
      await query(
        "INSERT INTO user_rules (org_id, user_id, severity, steps, quiet_hours, only_on_shift) VALUES ($1, $2, 'warning', $3::jsonb, NULL, true)",
        [c.orgId, userId, JSON.stringify([{ channel: 'email', delay_s: 0 }])],
      );
    });
    return userId;
  }

  async function warningIncident(c: Company, targets: readonly unknown[]): Promise<string> {
    const id = uuidv7();
    const snapshot = { policyId: 'p-it', version: 1, repeatTimes: 0, repeatPauseMin: 15, levels: [{ delayMin: 0, targets }] };
    await app.tenant(c.orgId, async ({ query }) =>
      query(
        `INSERT INTO incidents (org_id, id, number, kind, env_id, root_check_id, root_service_id, severity, status, title, started_at,
           escalation_level, escalation_policy_snapshot, opened_round_at)
         VALUES ($1, $2, (SELECT coalesce(max(number), 0) + 1 FROM incidents WHERE org_id = $1), 'check', $3, $4, $5, 'warning', 'triggered', 'gateway',
           now(), 0, $6, now())`,
        [c.orgId, id, c.envId, c.checkIds[0], c.serviceId, JSON.stringify(snapshot)],
      ),
    );
    return id;
  }

  /** The step0 notify row of the incident, fanned out by the real fan-out (no broker): the people of its children and the problems. */
  async function fanout(c: Company, incidentId: string): Promise<{ users: string[]; problems: unknown }> {
    const payload = { v: 1, source: 'incident', incidentId, envId: c.envId, severity: 'warning', reason: 'opened', audience: 'step0' };
    const [parent] = await app.tenant(c.orgId, async ({ query }) =>
      query("INSERT INTO outbox (org_id, kind, payload) VALUES ($1, 'notify', $2::jsonb) RETURNING id, created_at", [c.orgId, JSON.stringify(payload)]),
    );
    const created = parent?.['created_at'];
    if (!(created instanceof Date)) throw new Error('the parent row has a created_at');
    const logger = memoryLogger();
    const handler = new FanoutHandler({ app, logger, policy, senders: new Set(['email']), statusAuto: null });
    const id = String(parent?.['id']);
    const message = { kind: 'incident' as const, payload: { v: 1 as const, source: 'incident' as const, incidentId, envId: c.envId, severity: 'warning' as const, reason: 'opened', audience: 'step0' as const } };
    expect(await handler.handle({ orgId: c.orgId, id, kind: 'notify', message, attempts: 0, maxAttempts: 5, createdAtMs: created.getTime(), dueAtMs: null, nowMs: Date.now() })).toEqual({ kind: 'sent' });
    const children = await app.tenant(c.orgId, async ({ query }) => query("SELECT payload FROM outbox WHERE payload->>'source' = 'delivery' AND payload->>'parent' = $1", [id]));
    return {
      users: children.map((row) => String((row['payload'] as { target: { userId?: string } }).target.userId)).sort(),
      problems: logger.lines.find((line) => line.event === 'notifier.fanout_problems')?.fields['problems'] ?? [],
    };
  }

  it('the one on call leaves: the next member covers, is paged through the schedule and is on shift for the only-on-shift rule', async () => {
    const c = await createCompany(app, 1);
    const a = await onShiftMember(c, 'engineer');
    const b = await onShiftMember(c, 'engineer');
    const scheduleId = uuidv7();
    await app.tenant(c.orgId, async ({ query }) => {
      await query(
        `INSERT INTO schedules (org_id, id, name, timezone, handoff_dow, handoff_time, anchor_date, same_person_both_layers)
         VALUES ($1, $2, 'Backend', 'Europe/Berlin', 1, '10:00', '2026-11-30', false)`,
        [c.orgId, scheduleId],
      );
      await query(
        `INSERT INTO schedule_layers (org_id, id, schedule_id, kind, rotation_days, members, offset_days, restrictions)
         VALUES ($1, $2, $3, 'primary', 7, $4, 0, '[]'::jsonb)`,
        [c.orgId, uuidv7(), scheduleId, [a, b]],
      );
    });
    const incidentId = await warningIncident(c, [{ type: 'schedule', scheduleId, layer: 'primary' }]);
    // control: both are members, the rotation pages whoever has this week
    const before = await fanout(c, incidentId);
    expect(before.users).toHaveLength(1);
    const onCall = before.users[0]!;
    const cover = onCall === a ? b : a;
    await app.tenant(c.orgId, async ({ query }) => query('DELETE FROM memberships WHERE org_id = $1 AND user_id = $2', [c.orgId, onCall]));
    const after = await fanout(c, incidentId);
    expect(after.users).toEqual([cover]);
    expect(after.problems).not.toContain('notifier.person_not_on_shift');
    expect(after.problems).not.toContain('notifier.person_unknown');
  });

  it('a step whose only direct user left pages the admins in their place, as the escalation resolver', async () => {
    const c = await createCompany(app, 1);
    const owner = await onShiftMember(c, 'owner');
    const leaves = await onShiftMember(c, 'engineer');
    // the owner's only-on-shift rule would mute the fallback (off shift): the owner pages with every verified contact instead
    await app.tenant(c.orgId, async ({ query }) => query('DELETE FROM user_rules WHERE org_id = $1 AND user_id = $2', [c.orgId, owner]));
    await app.tenant(c.orgId, async ({ query }) => query('DELETE FROM memberships WHERE org_id = $1 AND user_id = $2', [c.orgId, leaves]));
    const { users, problems } = await fanout(c, await warningIncident(c, [{ type: 'user', userId: leaves }]));
    expect(users).toEqual([owner]);
    expect(problems).toContain('notifier.departed_targets');
  });
});

// ---- T-416: the personal M5 Recovery switch, stored by the API (user_notification_settings), read under the grants and RLS of dozor_app ----

describe('notifier and the recovery switch (T-416)', () => {
  beforeEach(reset);

  /** A member with a verified email and no personal rule (every verified contact at once). */
  async function member(c: Company): Promise<string> {
    const userId = uuidv7();
    await app.tenant(c.orgId, { userId }, async ({ query }) => {
      await query("INSERT INTO users (id, email, locale, timezone) VALUES ($1, $2, 'en', 'UTC')", [userId, `${userId}@example.invalid`]);
      await query("INSERT INTO memberships (org_id, user_id, role, scope_kind, env_scope) VALUES ($1, $2, 'engineer', 'all', '{}')", [c.orgId, userId]);
      await query("INSERT INTO user_contacts (user_id, id, type, value, verified_at) VALUES ($1, $2, 'email', $3, now())", [userId, uuidv7(), `r-${userId}@example.test`]);
    });
    return userId;
  }

  /** A resolved incident whose step 0 names the people, and the recovery route of the company to an email channel. */
  async function resolved(c: Company, people: readonly string[]): Promise<{ incidentId: string; channelId: string }> {
    const incidentId = uuidv7();
    const channelId = uuidv7();
    const snapshot = { policyId: 'p-it', version: 1, repeatTimes: 0, repeatPauseMin: 15, levels: [{ delayMin: 0, targets: people.map((userId) => ({ type: 'user', userId })) }] };
    await app.tenant(c.orgId, async ({ query }) => {
      await query(
        `INSERT INTO incidents (org_id, id, number, kind, env_id, root_check_id, root_service_id, severity, status, title, started_at,
           escalation_level, escalation_policy_snapshot, opened_round_at)
         VALUES ($1, $2, (SELECT coalesce(max(number), 0) + 1 FROM incidents WHERE org_id = $1), 'check', $3, $4, $5, 'warning', 'triggered', 'gateway',
           now(), 0, $6, now())`,
        [c.orgId, incidentId, c.envId, c.checkIds[0], c.serviceId, JSON.stringify(snapshot)],
      );
      await query("INSERT INTO notification_channels (org_id, id, type, name, config) VALUES ($1, $2, 'email', 'Ops', $3::jsonb)", [
        c.orgId,
        channelId,
        JSON.stringify({ addresses: ['ops@example.test'] }),
      ]);
      await query("INSERT INTO routes (org_id, event, channel_id) VALUES ($1, 'recovery', $2)", [c.orgId, channelId]);
    });
    return { incidentId, channelId };
  }

  /** The recovery notify row fanned out by the real fan-out: who the children go to (a user id or a channel id) and the problems. */
  async function recovery(c: Company, incidentId: string, notifierPolicy: NotifierPolicy = policy): Promise<{ to: string[]; problems: unknown }> {
    const payload = { v: 1 as const, source: 'incident' as const, incidentId, envId: c.envId, severity: 'warning' as const, reason: 'resolved', audience: 'recovery' as const };
    const [parent] = await app.tenant(c.orgId, async ({ query }) =>
      query("INSERT INTO outbox (org_id, kind, payload) VALUES ($1, 'notify', $2::jsonb) RETURNING id, created_at", [c.orgId, JSON.stringify(payload)]),
    );
    const created = parent?.['created_at'];
    if (!(created instanceof Date)) throw new Error('the parent row has a created_at');
    const logger = memoryLogger();
    const handler = new FanoutHandler({ app, logger, policy: notifierPolicy, senders: new Set(['email']), statusAuto: null });
    const id = String(parent?.['id']);
    const message = { kind: 'incident' as const, payload };
    expect(await handler.handle({ orgId: c.orgId, id, kind: 'notify', message, attempts: 0, maxAttempts: 5, createdAtMs: created.getTime(), dueAtMs: null, nowMs: Date.now() })).toEqual({ kind: 'sent' });
    const children = await app.tenant(c.orgId, async ({ query }) => query("SELECT payload FROM outbox WHERE payload->>'source' = 'delivery' AND payload->>'parent' = $1", [id]));
    return {
      to: children.map((row) => {
        const target = (row['payload'] as { target: { userId?: string; channelId?: string } }).target;
        return String(target.userId ?? target.channelId);
      }).sort(),
      problems: logger.lines.find((line) => line.event === 'notifier.fanout_problems')?.fields['problems'] ?? [],
    };
  }

  it('a member who switched recovery off hears nothing of it; the company channel and the member who never chose are paged', async () => {
    const c = await createCompany(app, 1);
    const off = await member(c);
    const never = await member(c);
    await app.tenant(c.orgId, async ({ query }) => query('INSERT INTO user_notification_settings (org_id, user_id, notify_recovery) VALUES ($1, $2, false)', [c.orgId, off]));
    const { incidentId, channelId } = await resolved(c, [off, never]);
    const first = await recovery(c, incidentId);
    expect(first.to).toEqual([channelId, never].sort());
    expect(first.problems).toContain('notifier.person_recovery_off');
    // switched on again: the next recovery reaches them too
    await app.tenant(c.orgId, async ({ query }) => query('UPDATE user_notification_settings SET notify_recovery = true WHERE org_id = $1 AND user_id = $2', [c.orgId, off]));
    const second = await recovery(c, incidentId);
    expect(second.to).toEqual([channelId, never, off].sort());
    expect(second.problems).not.toContain('notifier.person_recovery_off');
  });

  it('`skip` for those who never chose leaves them out; a member who chose on is paged; the switch of another company is never read', async () => {
    const c = await createCompany(app, 1);
    const other = await createCompany(app, 1);
    const on = await member(c);
    const never = await member(c);
    await app.tenant(c.orgId, async ({ query }) => query('INSERT INTO user_notification_settings (org_id, user_id, notify_recovery) VALUES ($1, $2, true)', [c.orgId, on]));
    // `never` is a member of the other company too, where they switched recovery off: that choice is not theirs in c
    await app.tenant(other.orgId, { userId: never }, async ({ query }) => {
      await query("INSERT INTO memberships (org_id, user_id, role, scope_kind, env_scope) VALUES ($1, $2, 'engineer', 'all', '{}')", [other.orgId, never]);
      await query('INSERT INTO user_notification_settings (org_id, user_id, notify_recovery) VALUES ($1, $2, false)', [other.orgId, never]);
    });
    const { incidentId, channelId } = await resolved(c, [on, never]);
    expect((await recovery(c, incidentId)).to).toEqual([channelId, never, on].sort());
    const skipped = await recovery(c, incidentId, { ...policy, recoveryWithoutChoice: 'skip' });
    expect(skipped.to).toEqual([channelId, on].sort());
    expect(skipped.problems).toContain('notifier.person_recovery_off');
  });
});

// ---- T-326: the language of a recipient, read in the scope of the company (RLS) ----

describe('the language of a recipient (T-326)', () => {
  const IOS_TOKEN = 'cd'.repeat(32);

  /** A member of `c` with users.locale `locale`, a verified push contact and one iOS device (the scope of the user who joins). */
  async function member(c: Company, locale: 'ru' | 'en'): Promise<{ userId: string; contactId: string }> {
    const userId = uuidv7();
    const contactId = uuidv7();
    await app.tenant(c.orgId, { userId }, async ({ query }) => {
      await query("INSERT INTO users (id, email, locale, timezone) VALUES ($1, $2, $3, 'UTC')", [userId, `${userId}@example.invalid`, locale]);
      await query("INSERT INTO memberships (org_id, user_id, role, scope_kind, env_scope) VALUES ($1, $2, 'engineer', 'all', '{}')", [c.orgId, userId]);
      await query("INSERT INTO user_contacts (user_id, id, type, value, verified_at) VALUES ($1, $2, 'push', 'devices', now())", [userId, contactId]);
      await query("INSERT INTO devices (user_id, id, platform, push_token, critical_allowed) VALUES ($1, $2, 'ios', $3, true)", [userId, uuidv7(), IOS_TOKEN]);
    });
    return { userId, contactId };
  }

  const localeIn = (scope: Company, orgId: string, userId: string): Promise<string | null> => app.tenant(scope.orgId, ({ query }) => loadUserLocale(query, orgId, userId));

  it('loadUserLocale: the stored value of a member; nobody for another company, also when its scope names the first one; nobody once left', async () => {
    const a = await createCompany(app, 0);
    const b = await createCompany(app, 0);
    const english = await member(a, 'en');
    const russian = await member(a, 'ru');
    expect(await localeIn(a, a.orgId, english.userId)).toBe('en');
    expect(await localeIn(a, a.orgId, russian.userId)).toBe('ru');
    // the member of A is nobody in B: no language, so the texts there are Russian
    expect(await localeIn(b, b.orgId, english.userId)).toBeNull();
    // the scope of B never reads a membership of A, whatever company the statement names (RLS)
    expect(await localeIn(b, a.orgId, english.userId)).toBeNull();
    // a scope of B as that very person: the self policy shows their own users row, the membership of B still decides
    expect(await app.tenant(b.orgId, { userId: english.userId }, ({ query }) => loadUserLocale(query, b.orgId, english.userId))).toBeNull();
    // the language is the person's, not the company's: joining B, they read English there too
    await app.tenant(b.orgId, { userId: english.userId }, async ({ query }) =>
      query("INSERT INTO memberships (org_id, user_id, role, scope_kind, env_scope) VALUES ($1, $2, 'engineer', 'all', '{}')", [b.orgId, english.userId]),
    );
    expect(await localeIn(b, b.orgId, english.userId)).toBe('en');
    await app.tenant(a.orgId, async ({ query }) => query('DELETE FROM memberships WHERE org_id = $1 AND user_id = $2', [a.orgId, english.userId]));
    expect(await localeIn(a, a.orgId, english.userId)).toBeNull();
  });

  it('the push sender reads the language with the share-locked membership: en gets English, ru Russian, under the grants and RLS of dozor_app', async () => {
    const c = await createCompany(app, 1);
    const incidentId = uuidv7();
    await app.tenant(c.orgId, async ({ query }) =>
      query(
        `INSERT INTO incidents (org_id, id, number, kind, env_id, root_check_id, root_service_id, severity, status, title, started_at,
           escalate_at, escalation_level, escalation_policy_snapshot, opened_round_at)
         VALUES ($1, $2, (SELECT coalesce(max(number), 0) + 1 FROM incidents WHERE org_id = $1), 'check', $3, $4, $5, 'critical', 'triggered',
           'gateway down', now(), now() + interval '5 minutes', 0, '{}'::jsonb, now())`,
        [c.orgId, incidentId, c.envId, c.checkIds[0], c.serviceId],
      ),
    );
    const apsFor = async (locale: 'ru' | 'en'): Promise<unknown> => {
      const m = await member(c, locale);
      const sent: unknown[] = [];
      const sender = new PushSender({
        app,
        logger: memoryLogger(),
        apns: {
          send: (_token, message) => {
            sent.push(message.payload['aps']);
            return Promise.resolve({ kind: 'sent' });
          },
        },
        fcm: null,
      });
      const payload = {
        v: 1,
        source: 'delivery',
        parent: '1',
        key: `push:${m.userId}`,
        channel: 'push',
        event: 'critical',
        subject: { type: 'incident', incidentId, envId: c.envId, severity: 'critical', reason: 'opened', audience: 'step0' },
        target: { type: 'contact', userId: m.userId, contactId: m.contactId },
        cancelOnAck: false,
      } as unknown as Delivery;
      const taken: TakenRow = { orgId: c.orgId, id: '1', kind: 'notify', message: { kind: 'delivery', payload }, attempts: 0, maxAttempts: 5, createdAtMs: Date.now(), dueAtMs: null, nowMs: Date.now() };
      expect(await sender.handle(taken, new AbortController().signal)).toEqual({ kind: 'sent' });
      expect(sent).toHaveLength(1);
      return sent[0];
    };
    /** title and body of the `aps.alert` of an APNs payload ('' when missing). */
    const alertOf = (aps: unknown): { readonly title: string; readonly body: string } => {
      const alert: unknown = typeof aps === 'object' && aps !== null ? Reflect.get(aps, 'alert') : null;
      const field = (name: string): string => {
        const value: unknown = typeof alert === 'object' && alert !== null ? Reflect.get(alert, name) : null;
        return typeof value === 'string' ? value : '';
      };
      return { title: field('title'), body: field('body') };
    };
    const english = alertOf(await apsFor('en'));
    expect(english.title).toMatch(/^Critical incident #\d+: gateway down$/);
    expect(english.body).toContain('Service: gateway');
    const russian = alertOf(await apsFor('ru'));
    expect(russian.title).toMatch(/^Критический инцидент #\d+: gateway down$/);
    expect(russian.body).toContain('Сервис: gateway');
  });
});

// ---- the last failure of an incident, {{check.error}} (T-431) ----

describe('the last failure of an incident (T-431)', () => {
  const MINUTE = 60_000;
  const LOOKBACK_MS = LAST_FAILURE_LOOKBACK_S * 1000;

  async function databaseNow(): Promise<number> {
    const rows = await system.system(({ query }) => query('SELECT now() AS now'));
    const now = rows[0]?.['now'];
    if (!(now instanceof Date)) throw new Error('the database gave no time');
    return now.getTime();
  }

  async function openIncident(c: Company, checkId: string, startedAt: number): Promise<string> {
    const incidentId = uuidv7();
    await app.tenant(c.orgId, async ({ query }) =>
      query(
        `INSERT INTO incidents (org_id, id, number, kind, env_id, root_check_id, root_service_id, severity, status, title, started_at,
           escalate_at, escalation_level, escalation_policy_snapshot, opened_round_at)
         VALUES ($1, $2, (SELECT coalesce(max(number), 0) + 1 FROM incidents WHERE org_id = $1), 'check', $3, $4, $5, 'critical', 'triggered',
           'gateway down', $6, $6::timestamptz + interval '5 minutes', 0, '{}'::jsonb, $6)`,
        [c.orgId, incidentId, c.envId, checkId, c.serviceId, new Date(startedAt)],
      ),
    );
    return incidentId;
  }

  /** A result row of `c` (through the results view of the company, as the writer stores it). */
  async function result(c: Company, r: { checkId: string; envId?: string; at: number; outcome: 'ok' | 'fail' | 'no_data'; error: string | null; location?: string }): Promise<void> {
    await app.tenant(c.orgId, async ({ query }) =>
      query('INSERT INTO check_results_of_org (time, org_id, check_id, env_id, location, outcome, error) VALUES ($1, $2, $3, $4, $5, $6, $7)', [
        new Date(r.at),
        c.orgId,
        r.checkId,
        r.envId ?? c.envId,
        r.location ?? 'fra',
        r.outcome,
        r.error,
      ]),
    );
  }

  const failureIn = async (scope: Company, orgId: string, incidentId: string) =>
    app.tenant(scope.orgId, async ({ query }) => {
      const incident = await loadIncident(query, orgId, incidentId);
      const push = await loadPushIncident(query, orgId, incidentId);
      // the email/Telegram and the push read are one definition
      expect(push === null ? null : { checkError: push.checkError, checkKind: push.checkKind }).toEqual(
        incident === null ? null : { checkError: incident.checkError, checkKind: incident.checkKind },
      );
      return incident === null ? null : { checkError: incident.checkError, checkKind: incident.checkKind };
    });

  it('the newest fail of the root check in the incident env, up to now; no_data, ok, another env, check or company and the future are not it', async () => {
    const now = await databaseNow();
    const check = uuidv7();
    const other = uuidv7();
    const a = await createCompany(app, 2, ['fra', 'hel'], [check, other]);
    // B has a check with the very same id and writes a result for the env id of A: only the company tells them apart
    const b = await createCompany(app, 1, ['fra', 'hel'], [check]);
    const incidentId = await openIncident(a, check, now - 10 * MINUTE);
    expect(await failureIn(a, a.orgId, incidentId)).toEqual({ checkError: null, checkKind: 'http' });

    await result(a, { checkId: check, at: now - 11 * MINUTE, outcome: 'fail', error: 'HTTP 503' });
    await result(a, { checkId: check, at: now - 5 * MINUTE, outcome: 'fail', error: 'auth_failed', location: 'hel' });
    await result(a, { checkId: check, at: now - 4 * MINUTE, outcome: 'no_data', error: 'secret_missing' });
    await result(a, { checkId: check, at: now - 3 * MINUTE, outcome: 'ok', error: null });
    await result(a, { checkId: check, envId: a.disabledEnvId, at: now - MINUTE, outcome: 'fail', error: 'other env' });
    await result(a, { checkId: other, at: now - MINUTE, outcome: 'fail', error: 'other check' });
    await result(a, { checkId: check, at: now + 60 * MINUTE, outcome: 'fail', error: 'future' });
    await result(b, { checkId: check, envId: a.envId, at: now - 30_000, outcome: 'fail', error: 'other company' });
    expect(await failureIn(a, a.orgId, incidentId)).toEqual({ checkError: 'auth_failed', checkKind: 'http' });

    // the scope of B never reads the incident of A, whatever company the statement names (RLS and the results view)
    expect(await failureIn(b, a.orgId, incidentId)).toBeNull();

    // two failures at one instant: either of them (no second sort key)
    await result(a, { checkId: check, at: now - 2 * MINUTE, outcome: 'fail', error: 'timeout 5000 ms', location: 'msk' });
    await result(a, { checkId: check, at: now - 2 * MINUTE, outcome: 'fail', error: 'HTTP 502', location: 'hel' });
    const tie = await failureIn(a, a.orgId, incidentId);
    expect(tie?.checkKind).toBe('http');
    expect(['timeout 5000 ms', 'HTTP 502']).toContain(tie?.checkError);

    // a check that is gone leaves its error; the words of a denial then are those of the token kinds (render.ts)
    await app.tenant(a.orgId, async ({ query }) => query('DELETE FROM checks WHERE org_id = $1 AND id = $2', [a.orgId, other]));
    const otherIncident = await openIncident(a, other, now - 10 * MINUTE);
    expect(await failureIn(a, a.orgId, otherIncident)).toEqual({ checkError: 'other check', checkKind: null });
  });

  it('a resolved incident: the last failure before the resolution', async () => {
    const now = await databaseNow();
    const c = await createCompany(app, 1);
    const check = c.checkIds[0]!;
    const incidentId = await openIncident(c, check, now - 10 * MINUTE);
    await result(c, { checkId: check, at: now - 9 * MINUTE, outcome: 'fail', error: 'forbidden' });
    await result(c, { checkId: check, at: now - 6 * MINUTE, outcome: 'fail', error: 'HTTP 500' });
    await result(c, { checkId: check, at: now - 2 * MINUTE, outcome: 'fail', error: 'after the resolution' });
    await app.tenant(c.orgId, async ({ query }) =>
      query("UPDATE incidents SET status = 'resolved', resolved_at = $3 WHERE org_id = $1 AND id = $2", [c.orgId, incidentId, new Date(now - 6 * MINUTE)]),
    );
    // exactly at the resolution is still before it
    expect(await failureIn(c, c.orgId, incidentId)).toEqual({ checkError: 'HTTP 500', checkKind: 'http' });
    await app.tenant(c.orgId, async ({ query }) =>
      query('UPDATE incidents SET resolved_at = $3 WHERE org_id = $1 AND id = $2', [c.orgId, incidentId, new Date(now - 6 * MINUTE - 1)]),
    );
    expect(await failureIn(c, c.orgId, incidentId)).toEqual({ checkError: 'forbidden', checkKind: 'http' });
  });

  it('the window ends at the resolution: a failure exactly LAST_FAILURE_LOOKBACK_S before it is read, one a millisecond older is not', async () => {
    const now = await databaseNow();
    const c = await createCompany(app, 1);
    const check = c.checkIds[0]!;
    // open for three days, resolved an hour ago: the window is one lookback before the resolution, not before the start
    const incidentId = await openIncident(c, check, now - 3 * 24 * 60 * MINUTE);
    const end = now - 60 * MINUTE;
    await app.tenant(c.orgId, async ({ query }) =>
      query("UPDATE incidents SET status = 'resolved', resolved_at = $3 WHERE org_id = $1 AND id = $2", [c.orgId, incidentId, new Date(end)]),
    );
    await result(c, { checkId: check, at: now - 3 * 24 * 60 * MINUTE - MINUTE, outcome: 'fail', error: 'the opening failure' });
    await result(c, { checkId: check, at: end - LOOKBACK_MS - 1, outcome: 'fail', error: 'too old' });
    expect(await failureIn(c, c.orgId, incidentId)).toEqual({ checkError: null, checkKind: 'http' });
    await result(c, { checkId: check, at: end - LOOKBACK_MS, outcome: 'fail', error: 'at the bound' });
    expect(await failureIn(c, c.orgId, incidentId)).toEqual({ checkError: 'at the bound', checkKind: 'http' });
  });

  it('an incident open longer than the lookback: only failures within one lookback before now; none there leaves check.error empty', async () => {
    const now = await databaseNow();
    const c = await createCompany(app, 1);
    const check = c.checkIds[0]!;
    const started = now - 3 * 24 * 60 * MINUTE;
    const incidentId = await openIncident(c, check, started);
    // failures at the start and just outside the window (the read runs a moment after `now`, so the margins are minutes)
    await result(c, { checkId: check, at: started - MINUTE, outcome: 'fail', error: 'the opening failure' });
    await result(c, { checkId: check, at: started + MINUTE, outcome: 'fail', error: 'auth_failed' });
    await result(c, { checkId: check, at: now - LOOKBACK_MS - 5 * MINUTE, outcome: 'fail', error: 'outside the window' });
    expect(await failureIn(c, c.orgId, incidentId)).toEqual({ checkError: null, checkKind: 'http' });
    await result(c, { checkId: check, at: now - LOOKBACK_MS + 5 * MINUTE, outcome: 'fail', error: 'within the window' });
    expect(await failureIn(c, c.orgId, incidentId)).toEqual({ checkError: 'within the window', checkKind: 'http' });
  });

  it('a push of the incident carries the denial in the language of the member, read under the grants and RLS of dozor_app', async () => {
    const now = await databaseNow();
    const c = await createCompany(app, 1);
    const check = c.checkIds[0]!;
    const incidentId = await openIncident(c, check, now - 10 * MINUTE);
    await result(c, { checkId: check, at: now - MINUTE, outcome: 'fail', error: 'auth_failed' });
    await app.tenant(c.orgId, async ({ query }) =>
      query("INSERT INTO message_templates (org_id, event, channel, body) VALUES ($1, 'critical', 'push', 'Ошибка: {{check.error}}')", [c.orgId]),
    );
    const userId = uuidv7();
    const contactId = uuidv7();
    await app.tenant(c.orgId, { userId }, async ({ query }) => {
      await query("INSERT INTO users (id, email, locale, timezone) VALUES ($1, $2, 'en', 'UTC')", [userId, `${userId}@example.invalid`]);
      await query("INSERT INTO memberships (org_id, user_id, role, scope_kind, env_scope) VALUES ($1, $2, 'engineer', 'all', '{}')", [c.orgId, userId]);
      await query("INSERT INTO user_contacts (user_id, id, type, value, verified_at) VALUES ($1, $2, 'push', 'devices', now())", [userId, contactId]);
      await query("INSERT INTO devices (user_id, id, platform, push_token, critical_allowed) VALUES ($1, $2, 'ios', $3, true)", [userId, uuidv7(), 'ef'.repeat(32)]);
    });
    const sent: unknown[] = [];
    const logger = memoryLogger();
    const sender = new PushSender({
      app,
      logger,
      apns: {
        send: (_token, message) => {
          sent.push(message.payload['aps']);
          return Promise.resolve({ kind: 'sent' });
        },
      },
      fcm: null,
    });
    const payload = {
      v: 1,
      source: 'delivery',
      parent: '1',
      key: `push:${userId}`,
      channel: 'push',
      event: 'critical',
      subject: { type: 'incident', incidentId, envId: c.envId, severity: 'critical', reason: 'opened', audience: 'step0' },
      target: { type: 'contact', userId, contactId },
      cancelOnAck: false,
    } as unknown as Delivery;
    const taken: TakenRow = { orgId: c.orgId, id: '1', kind: 'notify', message: { kind: 'delivery', payload }, attempts: 0, maxAttempts: 5, createdAtMs: Date.now(), dueAtMs: null, nowMs: Date.now() };
    expect(await sender.handle(taken, new AbortController().signal)).toEqual({ kind: 'sent' });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ alert: { body: 'Ошибка: access denied (401): check or renew the token' } });
    expect(JSON.stringify(logger.lines)).not.toMatch(/auth_failed|access denied/);
  });
});
