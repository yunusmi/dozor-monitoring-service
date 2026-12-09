// Status page mail (T-271) against the database of the slot (DOZOR_IT_SLOT): a published update and a maintenance window reach exactly
// the confirmed, not stopped subscribers whose components they touch, once each, although two consumers get every claim twice and two
// sweeps run at once; every mail carries an unsubscribe link the API accepts. The broker is replaced by a list (the claims are handed
// to the consumers directly), the mailer by a recorder; the relay, the take and the rows are real.
import { randomBytes, randomUUID } from 'node:crypto';
import type { MailMessage } from '@dozor/mailer/mailer';
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { readLink } from '../../../../api/src/modules/public/links.ts';
import { type App, appDatabase, type Company, createCompany, type System, systemDatabase } from '../../integration/support.ts';
import { DeliveryConsumer, type MessageHandler } from '../core/consumer.ts';
import { memoryLogger } from '../core/fakes.test-support.ts';
import { OutboxRelay } from '../core/relay.ts';
import { StatusFanout } from './fanout.ts';
import { StatusMailSender } from './mail.ts';
import { STATUS_MAIL_PARAMS } from './params.ts';
import { readStatusMessage } from './payload.ts';
import { announceDue } from './sweep.ts';

let app: App;
let system: System;
const KEYS = [randomBytes(32)];
const LINKS = { keys: KEYS, publicUrl: 'https://status.example.test' };
const HOUR = 3_600_000;

beforeAll(() => {
  app = appDatabase();
  system = systemDatabase();
});

afterAll(async () => {
  await app.close();
  await system.close();
});

beforeEach(async () => {
  // Rows of earlier tests and runs in this slot are final: the relay of a test sees only its own.
  await system.system(async ({ query }) => query("UPDATE outbox SET status = 'expired' WHERE status = 'pending'"));
});

interface Setup {
  readonly c: Company;
  readonly pageId: string;
  readonly slug: string;
  readonly subscribers: Readonly<Record<'all' | 'x' | 'unconfirmed' | 'stopped' | 'y', { readonly id: string; readonly email: string }>>;
}

async function setup(): Promise<Setup> {
  const c = await createCompany(app, 0);
  const other = uuidv7();
  const pageId = uuidv7();
  const slug = `it-${randomUUID().slice(0, 8)}`;
  const x = uuidv7();
  const y = uuidv7();
  const tag = randomUUID().slice(0, 6);
  const make = (name: string) => ({ id: uuidv7(), email: `${name}-${tag}@example.test` });
  const subscribers = { all: make('all'), x: make('x'), unconfirmed: make('unconfirmed'), stopped: make('stopped'), y: make('y') };
  await app.tenant(c.orgId, async ({ query }) => {
    await query("INSERT INTO services (org_id, id, name, type) VALUES ($1, $2, 'billing', 'http')", [c.orgId, other]);
    await query("INSERT INTO status_pages (org_id, id, name, slug, options) VALUES ($1, $2, 'Acme', $3, '{}'::jsonb)", [c.orgId, pageId, slug]);
    await query("INSERT INTO status_components (org_id, id, page_id, name, position, service_ids) VALUES ($1, $2, $3, 'API', 0, $4::uuid[]), ($1, $5, $3, 'Billing', 1, $6::uuid[])", [
      c.orgId,
      x,
      pageId,
      [c.serviceId],
      y,
      [other],
    ]);
    const rows: [typeof subscribers.all, string[], Date | null, Date | null][] = [
      [subscribers.all, [], new Date(), null],
      [subscribers.x, [x], new Date(), null],
      [subscribers.unconfirmed, [], null, null],
      [subscribers.stopped, [], new Date(Date.now() - HOUR), new Date()],
      [subscribers.y, [y], new Date(), null],
    ];
    for (const [s, components, confirmed, stopped] of rows) {
      await query("INSERT INTO subscribers (org_id, id, page_id, type, value, component_ids, confirmed_at) VALUES ($1, $2, $3, 'email', $4, $5::uuid[], $6)", [
        c.orgId,
        s.id,
        pageId,
        s.email,
        components,
        confirmed,
      ]);
      if (stopped !== null) await query('UPDATE subscribers SET unsubscribed_at = $3 WHERE org_id = $1 AND id = $2', [c.orgId, s.id, stopped]);
    }
  });
  return { c, pageId, slug, subscribers };
}

/** Two instances: one relay whose publishes are kept, two consumers that each process every claim twice, at the same time. */
function instances() {
  const sent: MailMessage[] = [];
  const logger = memoryLogger();
  const mailer = {
    send: (message: MailMessage) => {
      sent.push(message);
      return Promise.resolve({ status: 'sent' as const, messageId: message.messageId ?? '', kind: 'notification' as const });
    },
  };
  const consumer = () => {
    const fail: MessageHandler = { handle: () => Promise.resolve({ kind: 'failed', reason: 'not_here' }) };
    return new DeliveryConsumer({
      system,
      broker: { onConnect: () => undefined },
      logger,
      handlers: {
        fanout: fail,
        channels: {},
        status: { fanout: new StatusFanout({ app, logger }), mail: new StatusMailSender({ app, logger, mailer, links: LINKS, messageIdDomain: 'notify.example.test' }) },
      },
    });
  };
  const consumers = [consumer(), consumer()];
  const bodies: Buffer[] = [];
  const relay = new OutboxRelay({
    system,
    logger,
    broker: {
      connected: true,
      publish: (messages) => {
        for (const message of messages) bodies.push(message.body);
        return Promise.resolve();
      },
    },
  });
  /** Relay passes until nothing of the company is pending (children appear after their parent is fanned out). */
  async function drain(c: Company): Promise<void> {
    for (let pass = 0; pass < 20; pass += 1) {
      await relay.tick();
      const batch = bodies.splice(0);
      await Promise.all(batch.flatMap((body) => consumers.flatMap((one) => [one.process(body), one.process(body)])));
      const [left] = await app.tenant(c.orgId, async ({ query }) => query("SELECT count(*)::int AS n FROM outbox WHERE status = 'pending'"));
      if (left?.['n'] === 0) return;
    }
    throw new Error(`rows still pending: ${JSON.stringify(logger.lines.filter((line) => line.level !== 'info').slice(0, 5))}`);
  }
  return { sent, logger, drain };
}

const to = (sent: readonly MailMessage[], c: Setup): string[] =>
  sent
    .map((m) => Object.entries(c.subscribers).find(([, s]) => s.email === m.to)?.[0] ?? 'stranger')
    .sort();

describe('status page mail', () => {
  it('a published update: each confirmed subscriber once, never the unconfirmed or stopped one, with a link the API accepts', async () => {
    const s = await setup();
    const { c } = s;
    const updateId = uuidv7();
    // As the API publishes (apps/api/src/modules/status/updates.ts): the update and its outbox row in one transaction.
    await app.tenant(c.orgId, async ({ query }) => {
      await query("INSERT INTO status_updates (org_id, id, page_id, state, message) VALUES ($1, $2, $3, 'investigating', 'Смотрим')", [c.orgId, updateId, s.pageId]);
      await query("INSERT INTO outbox (org_id, kind, payload) VALUES ($1, 'status_email', $2::jsonb)", [c.orgId, JSON.stringify({ v: 1, source: 'status_update', pageId: s.pageId, updateId })]);
    });
    const run = instances();
    await run.drain(c);
    // An update without an incident touches the whole page: every active subscriber, whatever their components.
    expect(to(run.sent, s)).toEqual(['all', 'x', 'y']);
    for (const mail of run.sent) {
      expect(mail.subject).toBe('Обновление статуса «Acme»: Выясняем причину');
      const link = /https:\/\/status\.example\.test\/[a-z0-9-]+\/subscription\?unsubscribe=(\S+)/.exec(mail.text);
      const claims = readLink(KEYS, link?.[1], 'unsubscribe');
      expect(claims?.pageId).toBe(s.pageId);
      expect(Object.values(s.subscribers).find((sub) => sub.id === claims?.subscriberId)?.email).toBe(mail.to);
    }
    // Every child row is readable by the sender's schema; the parent and the children are all sent.
    const rows = await app.tenant(c.orgId, async ({ query }) => query("SELECT id, status, payload FROM outbox WHERE kind = 'status_email' ORDER BY id"));
    expect(rows.map((row) => row['status'])).toEqual(['sent', 'sent', 'sent', 'sent']);
    expect(rows.map((row) => readStatusMessage(row['payload'])?.kind)).toEqual(['status_update', 'status_delivery', 'status_delivery', 'status_delivery']);
    // The fan-out once more (a lost result): nothing new is written.
    const parent = rows[0];
    const message = readStatusMessage(parent?.['payload']);
    if (message === null) throw new Error('the parent is unreadable');
    const again = await new StatusFanout({ app, logger: run.logger }).handle({ orgId: c.orgId, id: String(parent?.['id']), kind: 'status_email', message, attempts: 0, maxAttempts: 5, createdAtMs: Date.now(), dueAtMs: null, nowMs: Date.now() });
    expect(again).toEqual({ kind: 'sent' });
    expect(run.logger.lines.filter((line) => line.event === 'status.fanout').at(-1)?.fields['written']).toBe(0);
    // the log carries keys and codes only
    expect(JSON.stringify(run.logger.lines)).not.toMatch(/example\.test|Смотрим/);
  });

  it('maintenance 24 h ahead: the subscribers of its components once, two sweeps at once; later confirmations get it too', async () => {
    const s = await setup();
    const { c } = s;
    const windows = { soon: uuidv7(), later: uuidv7(), running: uuidv7() };
    await app.tenant(c.orgId, async ({ query }) => {
      const insert = (id: string, startsIn: number) =>
        query("INSERT INTO maintenance_windows (org_id, id, title, starts_at, ends_at, service_ids, message, suppress_alerts) VALUES ($1, $2, 'DB upgrade', now() + $3::float8 * interval '1 millisecond', now() + ($3::float8 + 3600000) * interval '1 millisecond', $4::uuid[], 'Короткий простой', false)", [
          c.orgId,
          id,
          startsIn,
          [c.serviceId],
        ]);
      await insert(windows.soon, 23 * HOUR);
      await insert(windows.later, 25 * HOUR);
      await insert(windows.running, -HOUR / 2);
    });
    const sweep = () => app.tenant(c.orgId, { timeoutMs: 20_000 }, ({ query }) => announceDue(query, c.orgId, STATUS_MAIL_PARAMS, 50));
    const [first, second] = await Promise.all([sweep(), sweep()]);
    // one sweep locked the window and wrote its rows, the other skipped it (SKIP LOCKED) or found them written
    expect((first?.written ?? 0) + (second?.written ?? 0)).toBe(2);
    expect((await sweep()).written).toBe(0);
    const run = instances();
    await run.drain(c);
    // the window touches the API component: the whole-page subscriber and the one of API; Billing only (y) is not touched
    expect(to(run.sent, s)).toEqual(['all', 'x']);
    for (const mail of run.sent) {
      expect(mail.subject).toBe('Плановые работы «Acme»: DB upgrade');
      expect(mail.text).toMatch(/subscription\?unsubscribe=v1\./);
    }
    // a subscriber confirmed after the announcement still gets it at the next pass, nobody else again
    await app.tenant(c.orgId, async ({ query }) => query('UPDATE subscribers SET confirmed_at = now() WHERE org_id = $1 AND id = $2', [c.orgId, s.subscribers.unconfirmed.id]));
    expect((await sweep()).written).toBe(1);
    await run.drain(c);
    expect(to(run.sent, s)).toEqual(['all', 'unconfirmed', 'x']);
  });
});
