// The notifier started by startWorker (T-221) against the dev stand: a built worker relays the notify row the incident engine wrote and
// delivers its mails through the mailer the worker made from the SMTP config (a fake transport: no SMTP, no network); close() stops the
// relay, then the delivery consumer, then closes the mailer and the broker, and a failing step does not skip the rest; a start that
// fails closes the mailer, and when the relay was already ticking it is stopped before the broker closes; on a vhost without the notify
// queue the relay's first claims are not dropped (T-354: the broker declares it before it counts as connected). An opt-in block at the end
// sends through the real mailer to the dev stand's Mailpit.
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { uuidv7 } from '@dozor/database/client';
import type { MailMessage } from '@dozor/mailer/mailer';
import { afterAll, beforeAll, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { Broker, type Setup } from '../amqp/broker.ts';
import { loadConfig } from '../config.ts';
import { EscalationTimer } from '../escalation/timer.ts';
import { IncidentEngine } from '../incidents/engine.ts';
import type { RunJob } from '../jobs/job.ts';
import { silentLogger } from '../logger.ts';
import { DeliveryConsumer } from '../notifier/core/consumer.ts';
import { memoryLogger } from '../notifier/core/fakes.test-support.ts';
import type { ApnsTransport } from '../notifier/push/apns.ts';
import { OutboxRelay } from '../notifier/core/relay.ts';
import { DELIVER_QUEUE } from '../notifier/core/topology.ts';
import { ResultWriter } from '../results/writer.ts';
import type { RunResult } from '../runner/runner.ts';
import { runKey } from '../schedule/slots.ts';
import { startWorker, type WorkerMailer } from '../worker.ts';
import { AMQP_URL, type App, appDatabase, type Company, createCompany, DATABASE, REDIS_URL, removeAllChecks, type System, systemDatabase, waitFor, withAmqp } from './support.ts';

const KEY = `k1:active:${randomBytes(32).toString('base64')}`;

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
  // rows of earlier runs in this slot are final: only the rows of the test are delivered
  await system.system(async ({ query }) => query("UPDATE outbox SET status = 'expired' WHERE status = 'pending'"));
  await removeAllChecks(app, system);
});

const env = (over: Record<string, string> = {}) => ({
  DATABASE_URL: `postgresql://dozor_app:dev-only-app@127.0.0.1:54329/${DATABASE}`,
  DATABASE_SYSTEM_URL: `postgresql://dozor_system:dev-only-system@127.0.0.1:54329/${DATABASE}`,
  AMQP_URL,
  REDIS_URL,
  WORKER_SCHEDULER: 'off',
  WORKER_NOTIFIER: 'on',
  NOTIFIER_EMAIL: 'on',
  NOTIFIER_WEBHOOK: 'off',
  NOTIFIER_TELEGRAM: 'off',
  SMTP_HOST: '127.0.0.1',
  SMTP_PORT: '10259',
  SMTP_TLS: 'plain-loopback',
  SMTP_FROM: 'alerts@notify.dozor.example',
  NOTIFIER_MESSAGE_ID_DOMAIN: 'notify.dozor.example',
  // NOTIFIER_EMAIL=on needs the keyring of the invite mail (T-251)
  ENCRYPTION_KEY: KEY,
  ...over,
});

/** A mailer that records what it is given and when it is closed (a fake transport: nothing leaves the process). */
function fakeMailer(): WorkerMailer & { readonly sent: MailMessage[]; readonly close: Mock<() => Promise<void>> } {
  const sent: MailMessage[] = [];
  return {
    sent,
    send: (message) => {
      sent.push(message);
      return Promise.resolve({ status: 'sent', messageId: message.messageId ?? '', kind: 'notification' });
    },
    close: vi.fn(() => Promise.resolve()),
  };
}

const INTERVAL_MS = 30_000;
const fail: RunResult = { outcome: 'fail', latencyMs: 12, status: 503, error: 'HTTP 503', payload: null };

function jobOf(c: Company, checkId: string, location: 'fra' | 'hel', slotAt: number): RunJob {
  return { v: 1, key: runKey(c.orgId, checkId, c.envId, location, slotAt), orgId: c.orgId, checkId, envId: c.envId, location, kind: 'http', slotAt, expiresAt: slotAt + INTERVAL_MS, timeoutMs: 2_000 };
}

/** A company whose check opens an incident routed to an email channel of two addresses: the engine writes one notify row. */
async function openedIncident(addresses: readonly string[] = ['ops@example.test', 'cto@example.test']): Promise<{ c: Company; parent: string }> {
  const c = await createCompany(app, 1);
  const check = c.checkIds[0]!;
  const channelId = uuidv7();
  await app.tenant(c.orgId, async ({ query }) => {
    await query('INSERT INTO check_due (org_id, check_id, due_at) VALUES ($1, $2, $3)', [c.orgId, check, new Date(Date.now() + 3_600_000)]);
    await query("INSERT INTO notification_channels (org_id, id, type, name, config) VALUES ($1, $2, 'email', 'Ops', $3::jsonb)", [
      c.orgId,
      channelId,
      JSON.stringify({ addresses }),
    ]);
    await query("INSERT INTO routes (org_id, event, channel_id) VALUES ($1, 'critical', $2)", [c.orgId, channelId]);
  });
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
  return { c, parent: String(parents[0]?.['id']) };
}

const rowsOf = async (c: Company) => app.tenant(c.orgId, async ({ query }) => query('SELECT id, status, payload FROM outbox ORDER BY id'));

describe('notifier wiring (T-221)', () => {
  it('a built worker relays and delivers a notify row end to end; close() stops relay, consumer, mailer, broker in that order', async () => {
    const { c, parent } = await openedIncident();
    // spies call through: they record the order of the calls without changing what the methods do
    const relaySpy = vi.spyOn(OutboxRelay.prototype, 'stop');
    const consumerSpy = vi.spyOn(DeliveryConsumer.prototype, 'stop');
    const brokerSpy = vi.spyOn(Broker.prototype, 'close');
    const mailer = fakeMailer();
    const logger = memoryLogger();
    const worker = await startWorker(loadConfig(env()), { logger, runner: null, relayTickMs: 50, mailer: () => mailer });
    try {
      expect(worker.notifier?.relay).not.toBeNull();
      await waitFor(async () => {
        const all = await rowsOf(c);
        return all.length === 3 && all.every((row) => row['status'] === 'sent');
      }, 20_000, 'the notify row and its two mails to be sent').catch(async (error: unknown) => {
        const seen = (await rowsOf(c)).map((row) => row['status']);
        throw new Error(`${error instanceof Error ? error.message : 'timeout'}: ${JSON.stringify({ seen, events: logger.events() })}`);
      });
      expect(mailer.sent.map((m) => m.to).sort()).toEqual(['cto@example.test', 'ops@example.test']);
      for (const m of mailer.sent) {
        expect(m.messageId).toMatch(/^<dozor-\d+@notify\.dozor\.example>$/);
        expect(m.subject).toContain('#1');
      }
      const children = (await rowsOf(c)).slice(1).map((row) => row['payload']);
      expect(children).toEqual([
        expect.objectContaining({ source: 'delivery', parent, channel: 'email' }),
        expect.objectContaining({ source: 'delivery', parent, channel: 'email' }),
      ]);
      expect(logger.events()).toContain('notifier.sent');
      expect(logger.events().filter((e) => ['notifier.relay_failed', 'notifier.handler_failed', 'notifier.take_failed'].includes(e))).toEqual([]);
      // the log carries keys and codes only: no address, no title
      expect(JSON.stringify(logger.lines)).not.toMatch(/example\.test|gateway/);
    } finally {
      await worker.close(1_000);
    }
    const first = (calls: readonly number[]): number => calls[0] ?? Number.NaN;
    const spies = [relaySpy, consumerSpy, mailer.close, brokerSpy];
    const order = spies.map((spy) => first(spy.mock.invocationCallOrder));
    const counts = spies.map((spy) => spy.mock.calls.length);
    // restoring also clears what the spies recorded: read it first
    relaySpy.mockRestore();
    consumerSpy.mockRestore();
    brokerSpy.mockRestore();
    // relay -> delivery consumer -> mailer -> broker, each once
    expect(counts).toEqual([1, 1, 1, 1]);
    expect(order.every(Number.isInteger)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // a second close is the same stop
    await worker.close(1_000);
    expect(mailer.close).toHaveBeenCalledTimes(1);
  });

  it('a vhost without the notify queue: the first claims are not dropped, delivery takes far less than a claim lease (T-354)', async () => {
    const { c } = await openedIncident();
    await withAmqp(async (model) => {
      const channel = await model.createChannel();
      await channel.deleteQueue(DELIVER_QUEUE);
      await channel.close();
    });
    // The window of the race made wide: every setup of the broker (the delivery consumer's declaration among them) starts only
    // SETUP_DELAY_MS after the broker counts as connected, while the relay ticks every 50 ms and publishes as soon as it is connected.
    const SETUP_DELAY_MS = 500;
    const original: unknown = Reflect.get(Broker.prototype, 'onConnect');
    if (typeof original !== 'function') throw new Error('Broker.prototype.onConnect is not a function');
    const onConnect = vi.spyOn(Broker.prototype, 'onConnect').mockImplementation(function (this: Broker, setup: Setup): void {
      const slow: Setup = async (model) => {
        await new Promise((resolve) => setTimeout(resolve, SETUP_DELAY_MS));
        await setup(model);
      };
      Reflect.apply(original, this, [slow]);
    });
    const mailer = fakeMailer();
    const logger = memoryLogger();
    const startedAt = Date.now();
    let worker: Awaited<ReturnType<typeof startWorker>> | null = null;
    try {
      worker = await startWorker(loadConfig(env()), { logger, runner: null, relayTickMs: 50, mailer: () => mailer });
      // a claim the broker dropped would wait CLAIM_LEASE_MS (60 s) before it is published again
      await waitFor(async () => {
        const all = await rowsOf(c);
        return all.length === 3 && all.every((row) => row['status'] === 'sent');
      }, 15_000, 'the notify row and its two mails to be sent').catch(async (error: unknown) => {
        const seen = (await rowsOf(c)).map((row) => row['status']);
        throw new Error(`${error instanceof Error ? error.message : 'timeout'}: ${JSON.stringify({ seen, events: logger.events() })}`);
      });
      expect(Date.now() - startedAt).toBeLessThan(15_000);
      const events = logger.events();
      // the test hit the window: the relay published before the setups were done (amqp.connected is logged after them)
      expect(events.indexOf('notifier.published')).toBeGreaterThanOrEqual(0);
      expect(events.indexOf('notifier.published')).toBeLessThan(events.indexOf('amqp.connected'));
      expect(mailer.sent.map((m) => m.to).sort()).toEqual(['cto@example.test', 'ops@example.test']);
    } finally {
      onConnect.mockRestore();
      await worker?.close(1_000);
    }
  });

  it('WORKER_NOTIFIER off: no relay, no delivery consumer, no mailer', async () => {
    const made = vi.fn();
    const worker = await startWorker(loadConfig(env({ WORKER_NOTIFIER: 'off' })), { logger: silentLogger, runner: null, mailer: made });
    try {
      expect(worker.notifier).toBeNull();
      expect(made).not.toHaveBeenCalled();
    } finally {
      await worker.close(1_000);
    }
  });

  it('a start that fails after the mailer was made (before the relay starts) closes the mailer', async () => {
    const mailer = fakeMailer();
    const ticks = vi.spyOn(OutboxRelay.prototype, 'tick');
    const config = loadConfig(env());
    // a Message-ID domain the EmailSender refuses (loadConfig never gives one): the start fails after the mailer exists
    const broken = { ...config, notifier: { email: { ...config.notifier!.email!, messageIdDomain: 'not a domain' }, webhook: null, push: config.notifier!.push } };
    await expect(startWorker(broken, { logger: silentLogger, runner: null, relayTickMs: 20, mailer: () => mailer })).rejects.toBeInstanceOf(RangeError);
    expect(mailer.close).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(ticks).not.toHaveBeenCalled();
    ticks.mockRestore();
  });

  it('a mailer factory that throws stops the start; nothing keeps running', async () => {
    const ticks = vi.spyOn(OutboxRelay.prototype, 'tick');
    await expect(
      startWorker(loadConfig(env()), {
        logger: silentLogger,
        runner: null,
        relayTickMs: 20,
        mailer: () => {
          throw new Error('no mailer');
        },
      }),
    ).rejects.toThrow('no mailer');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(ticks).not.toHaveBeenCalled();
    ticks.mockRestore();
  });

  it('a step that fails after the relay is ticking stops the relay and the delivery consumer before the broker closes', async () => {
    const ticks = vi.spyOn(OutboxRelay.prototype, 'tick');
    const relayStop = vi.spyOn(OutboxRelay.prototype, 'stop');
    const consumerStop = vi.spyOn(DeliveryConsumer.prototype, 'stop');
    const brokerClose = vi.spyOn(Broker.prototype, 'close');
    let ticksAtFailure = 0;
    // the last step of the start (after broker.start() and the scheduler) fails
    const escalationStart = vi.spyOn(EscalationTimer.prototype, 'start').mockImplementation(() => {
      ticksAtFailure = ticks.mock.calls.length;
      throw new Error('escalation start failed');
    });
    const mailer = fakeMailer();
    try {
      await expect(
        startWorker(loadConfig(env({ WORKER_SCHEDULER: 'on' })), { logger: silentLogger, runner: null, relayTickMs: 20, mailer: () => mailer }),
      ).rejects.toThrow('escalation start failed');
      // the relay was running when the start failed (its first pass is due at once, broker.start() waits for the network)
      expect(ticksAtFailure).toBeGreaterThan(0);
      expect(relayStop).toHaveBeenCalledTimes(1);
      expect(consumerStop).toHaveBeenCalledWith(0);
      expect(relayStop.mock.invocationCallOrder[0]).toBeLessThan(brokerClose.mock.invocationCallOrder[0] ?? 0);
      expect(mailer.close).toHaveBeenCalledTimes(1);
      // stopped: no pass starts any more (ten tick periods)
      const after = ticks.mock.calls.length;
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(ticks.mock.calls.length).toBe(after);
    } finally {
      for (const spy of [ticks, relayStop, consumerStop, brokerClose, escalationStart]) spy.mockRestore();
    }
  });

  it('a step of close() that fails does not skip the rest: mailer, broker and databases still close, the failure is thrown', async () => {
    const mailer = fakeMailer();
    const logger = memoryLogger();
    const brokerClose = vi.spyOn(Broker.prototype, 'close');
    const consumerStop = vi.spyOn(DeliveryConsumer.prototype, 'stop').mockRejectedValueOnce(new Error('consumer stop failed'));
    const worker = await startWorker(loadConfig(env()), { logger, runner: null, relayTickMs: 50, mailer: () => mailer });
    try {
      await expect(worker.close(1_000)).rejects.toThrow('consumer stop failed');
      expect(mailer.close).toHaveBeenCalledTimes(1);
      expect(brokerClose).toHaveBeenCalledTimes(1);
      expect(logger.events()).toEqual(expect.arrayContaining(['worker.consumers_stop_failed', 'worker.stopped']));
      expect(logger.events()).not.toContain('worker.close_failed');
      expect(logger.lines.find((line) => line.event === 'worker.stopped')?.fields).toEqual({ failures: 1 });
    } finally {
      consumerStop.mockRestore();
      brokerClose.mockRestore();
      // the consumer was not stopped by the failing call: stop its subscription for the next tests
      await worker.notifier?.consumer.stop(0);
    }
  });

  it('webhooks over plain http are allowed only next to https, and every start warns', async () => {
    const webhookEnv = env({ NOTIFIER_EMAIL: 'off', NOTIFIER_WEBHOOK: 'on', ENCRYPTION_KEY: KEY });
    for (const [schemes, warned] of [
      ['https', false],
      ['https,http', true],
    ] as const) {
      const logger = memoryLogger();
      const worker = await startWorker(loadConfig({ ...webhookEnv, NOTIFIER_WEBHOOK_SCHEMES: schemes }), { logger, runner: null });
      try {
        expect(logger.events().includes('notifier.webhook_plain_http')).toBe(warned);
      } finally {
        await worker.close(1_000);
      }
    }
  });
});

// ---- opt-in: the real mailer the worker makes from loadConfig, against the Mailpit of the dev stand ----
// DOZOR_MAILPIT=1 DOZOR_IT_SLOT=<slot> pnpm exec vitest run --config vitest.integration.config.ts src/integration/notifier-wiring.integration.ts
// SMTP 127.0.0.1:10259, the UI API on 127.0.0.1:18259; recipients only under example.test, one address per run; only the messages of
// the run are deleted. Without DOZOR_MAILPIT=1 the block is not defined at all (the integration run counts skipped tests as red).

const MAILPIT_API = 'http://127.0.0.1:18259/api/v1';

function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
}

async function mailpit(path: string, init?: RequestInit): Promise<unknown> {
  const response = await fetch(`${MAILPIT_API}${path}`, init);
  if (!response.ok) throw new Error(`Mailpit API ${init?.method ?? 'GET'} ${path.split('?')[0]} answered ${response.status}`);
  const text = await response.text();
  return text === '' || !(response.headers.get('content-type') ?? '').includes('json') ? undefined : (JSON.parse(text) as unknown);
}

// ---- the push channel (T-304) ----

const IOS_TOKEN = 'ab'.repeat(32);
const EC_PEM = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
const APNS_ENV = { APNS_KEY_ID: 'KEY1234567', APNS_TEAM_ID: 'TEAM123456', APNS_BUNDLE_ID: 'dev.dozor.app', APNS_PRIVATE_KEY: EC_PEM };

/** A member with a verified push contact and an iOS device, an open incident and one push delivery row of the notifier (kind notify). */
async function pushDelivery(): Promise<Company> {
  const c = await createCompany(app, 0);
  const userId = uuidv7();
  const contactId = uuidv7();
  const incidentId = uuidv7();
  await app.tenant(c.orgId, { userId }, async ({ query }) => {
    await query("INSERT INTO users (id, email, locale, timezone) VALUES ($1, $2, 'ru', 'Europe/Moscow')", [userId, `${userId}@example.invalid`]);
    await query("INSERT INTO memberships (org_id, user_id, role, scope_kind, env_scope) VALUES ($1, $2, 'engineer', 'all', '{}')", [c.orgId, userId]);
    await query("INSERT INTO user_contacts (user_id, id, type, value, verified_at) VALUES ($1, $2, 'push', 'devices', now())", [userId, contactId]);
    await query("INSERT INTO devices (user_id, id, platform, push_token, critical_allowed) VALUES ($1, $2, 'ios', $3, true)", [userId, uuidv7(), IOS_TOKEN]);
  });
  await app.tenant(c.orgId, async ({ query }) => {
    await query(
      `INSERT INTO incidents (org_id, id, number, kind, env_id, root_check_id, root_service_id, severity, status, title, started_at,
         escalate_at, escalation_level, escalation_policy_snapshot, opened_round_at)
       VALUES ($1, $2, 1, 'check', $3, $4, $5, 'critical', 'triggered', 'gateway down', now(), NULL, 0, '{}'::jsonb, now())`,
      [c.orgId, incidentId, c.envId, uuidv7(), c.serviceId],
    );
    const payload = {
      v: 1,
      source: 'delivery',
      parent: '1',
      key: `push-${incidentId}`,
      channel: 'push',
      event: 'critical',
      subject: { type: 'incident', incidentId, envId: c.envId, severity: 'critical', reason: 'opened', audience: 'step0' },
      target: { type: 'contact', userId, contactId },
      cancelOnAck: false,
    };
    await query("INSERT INTO outbox (org_id, kind, payload) VALUES ($1, 'notify', $2::jsonb)", [c.orgId, JSON.stringify(payload)]);
  });
  return c;
}

describe('push wiring (T-304)', () => {
  it('a worker with credentials: the push delivery reaches PushSender and the (fake) APNs; the channel closes with the worker', async () => {
    const c = await pushDelivery();
    const post = vi.fn<ApnsTransport['post']>(() => Promise.resolve({ status: 200, headers: {}, body: '' }));
    const close = vi.fn(() => Promise.resolve());
    const logger = memoryLogger();
    const worker = await startWorker(loadConfig(env({ NOTIFIER_EMAIL: 'off', ...APNS_ENV })), { logger, runner: null, relayTickMs: 50, push: { apnsTransport: { post, close } } });
    try {
      await waitFor(async () => (await rowsOf(c)).every((row) => row['status'] === 'sent'), 20_000, 'the push delivery to be sent').catch((error: unknown) => {
        throw new Error(`${error instanceof Error ? error.message : 'timeout'}: ${JSON.stringify(logger.lines)}`);
      });
      expect(post).toHaveBeenCalledTimes(1);
      expect(post.mock.calls[0]?.[0]).toContain(IOS_TOKEN);
      expect(logger.events()).toContain('notifier.push');
      expect(logger.events()).not.toContain('notifier.push_off');
    } finally {
      await worker.close(1_000);
    }
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('a worker without credentials: push_off at start, the delivery is cancelled at once, no notifier.no_sender and no retry', async () => {
    const c = await pushDelivery();
    const logger = memoryLogger();
    const worker = await startWorker(loadConfig(env({ NOTIFIER_EMAIL: 'off' })), { logger, runner: null, relayTickMs: 50 });
    try {
      await waitFor(async () => (await rowsOf(c)).every((row) => row['status'] === 'expired'), 20_000, 'the push delivery to be cancelled').catch((error: unknown) => {
        throw new Error(`${error instanceof Error ? error.message : 'timeout'}: ${JSON.stringify(logger.lines)}`);
      });
      expect(logger.events()).toContain('notifier.push_off');
      expect(logger.lines.find((line) => line.event === 'notifier.cancelled')?.fields).toMatchObject({ reason: 'push_off' });
      expect(logger.events()).not.toContain('notifier.no_sender');
      expect(logger.events()).not.toContain('notifier.deferred');
    } finally {
      await worker.close(1_000);
    }
  });
});

if (process.env['DOZOR_MAILPIT'] === '1') {
  describe('notifier wiring through Mailpit (opt-in, DOZOR_MAILPIT=1)', () => {
    it('the worker sends the mails of a notify row through the mailer built from SMTP_* (createMailer, plain-loopback to Mailpit)', async () => {
      const run = uuidv7();
      const addresses = [`t221-${run}-a@example.test`, `t221-${run}-b@example.test`];
      const { c } = await openedIncident(addresses);
      const logger = memoryLogger();
      // no `mailer` dependency: the worker makes the real one with createMailer(config.notifier.email.mailer)
      const worker = await startWorker(loadConfig(env()), { logger, runner: null, relayTickMs: 50 });
      const ids: string[] = [];
      try {
        await waitFor(async () => {
          const all = await rowsOf(c);
          return all.length === 3 && all.every((row) => row['status'] === 'sent');
        }, 30_000, 'the mails to reach Mailpit').catch((error: unknown) => {
          throw new Error(`${error instanceof Error ? error.message : 'timeout'}: ${JSON.stringify(logger.events())}`);
        });
        const outboxIds = new Set((await rowsOf(c)).slice(1).map((row) => String(row['id'])));
        for (const address of addresses) {
          const found = field(await mailpit(`/search?query=${encodeURIComponent(`to:${address}`)}&limit=10`), 'messages');
          expect(Array.isArray(found) && found.length === 1).toBe(true);
          const message: unknown = Array.isArray(found) ? found[0] : undefined;
          ids.push(String(field(message, 'ID')));
          expect(field(message, 'Subject')).toEqual(expect.stringContaining('#1'));
          expect(field(field(message, 'From'), 'Address')).toBe('alerts@notify.dozor.example');
          const messageId = String(field(message, 'MessageID'));
          const match = /^dozor-(\d+)@notify\.dozor\.example$/.exec(messageId);
          expect(match).not.toBeNull();
          expect(outboxIds.has(match?.[1] ?? '')).toBe(true);
        }
      } finally {
        await worker.close(1_000);
        if (ids.length > 0) await mailpit('/messages', { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ IDs: ids }) });
      }
    });
  });
}
