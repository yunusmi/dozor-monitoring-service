// The notifier started by startWorker (T-221) against the dev stand: a built worker relays the notify row the incident engine wrote and
// delivers its mails through the mailer the worker made from the SMTP config (a fake transport: no SMTP, no network); close() stops the
// relay, then the delivery consumer, then closes the mailer and the broker; a start that fails after the mailer was made closes it and
// leaves no relay running.
import { uuidv7 } from '@dozor/database/client';
import type { MailMessage } from '@dozor/mailer/mailer';
import { afterAll, beforeAll, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { Broker } from '../amqp/broker.ts';
import { loadConfig } from '../config.ts';
import { IncidentEngine } from '../incidents/engine.ts';
import type { RunJob } from '../jobs/job.ts';
import { silentLogger } from '../logger.ts';
import { DeliveryConsumer } from '../notifier/core/consumer.ts';
import { memoryLogger } from '../notifier/core/fakes.test-support.ts';
import { OutboxRelay } from '../notifier/core/relay.ts';
import { ResultWriter } from '../results/writer.ts';
import type { RunResult } from '../runner/runner.ts';
import { runKey } from '../schedule/slots.ts';
import { startWorker, type WorkerMailer } from '../worker.ts';
import { AMQP_URL, type App, appDatabase, type Company, createCompany, DATABASE, REDIS_URL, removeAllChecks, type System, systemDatabase, waitFor } from './support.ts';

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
  SMTP_HOST: '127.0.0.1',
  SMTP_PORT: '1025',
  SMTP_TLS: 'plain-loopback',
  SMTP_FROM: 'alerts@notify.dozor.example',
  NOTIFIER_MESSAGE_ID_DOMAIN: 'notify.dozor.example',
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
async function openedIncident(): Promise<{ c: Company; parent: string }> {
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

  it('a start that fails after the mailer was made closes it and leaves no relay running', async () => {
    const mailer = fakeMailer();
    const ticks = vi.spyOn(OutboxRelay.prototype, 'tick');
    const config = loadConfig(env());
    // a Message-ID domain the EmailSender refuses (loadConfig never gives one): the start fails after the mailer exists
    const broken = { ...config, notifier: { email: { ...config.notifier!.email!, messageIdDomain: 'not a domain' }, webhook: null } };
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
});
