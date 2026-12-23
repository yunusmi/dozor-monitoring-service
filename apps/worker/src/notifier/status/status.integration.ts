// Status page mail (T-271) against the database of the slot (DOZOR_IT_SLOT): a published update and a maintenance window reach exactly
// the confirmed, not stopped subscribers whose components they touch, once each, although two consumers get every claim twice and two
// sweeps run at once; every mail carries an unsubscribe link the API accepts. The broker is replaced by a list (the claims are handed
// to the consumers directly), the mailer by a recorder; the relay, the take and the rows are real.
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createNetworkPolicy } from '@dozor/checkers/cloud';
import { webhookCanonicalString } from '@dozor/core/notify';
import { verifyWebhook } from '@dozor/crypto/hmac';
import { parseKeyring, statusWebhookSecret } from '@dozor/crypto/keyring';
import { Secret } from '@dozor/crypto/redact';
import type { MailMessage } from '@dozor/mailer/mailer';
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { hashListed, readLinkV2, webhookConfirmLink } from '../../../../api/src/modules/public/links.ts';
import type { TelegramFetch } from '../telegram/api.ts';
import { type App, appDatabase, type Company, createCompany, type System, systemDatabase } from '../../integration/support.ts';
import { DeliveryConsumer, type MessageHandler, type TakenStatusRow } from '../core/consumer.ts';
import { memoryLogger } from '../core/fakes.test-support.ts';
import { OutboxRelay } from '../core/relay.ts';
import { StatusFanout } from './fanout.ts';
import { UNSUBSCRIBE_HASHES } from './links.ts';
import { StatusMailSender, type StatusMailOptions } from './mail.ts';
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

/** The stored hashes of the unsubscribe links of a subscriber (unsubscribe_links, 0004-12), oldest first. */
async function unsubscribeHashOf(c: Company, subscriberId: string): Promise<unknown[]> {
  const rows = await app.tenant(c.orgId, async ({ query }) =>
    query('SELECT link_hash FROM unsubscribe_links WHERE org_id = $1 AND subscriber_id = $2 ORDER BY created_at, link_hash', [c.orgId, subscriberId]),
  );
  return rows.map((row) => row['link_hash']);
}

/** Two instances: one relay whose publishes are kept, two consumers that each process every claim twice, at the same time. */
function instances(extra: Partial<StatusMailOptions> = {}) {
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
        status: { fanout: new StatusFanout({ app, logger }), mail: new StatusMailSender({ app, logger, mailer, links: LINKS, messageIdDomain: 'notify.example.test', ...extra }) },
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
      // T-270: the API reads company, page and subscriber from the token and compares its hash with the stored ones (no key)
      const claims = readLinkV2(link?.[1], 'unsubscribe');
      expect(claims?.orgId).toBe(c.orgId);
      expect(claims?.pageId).toBe(s.pageId);
      expect(Object.values(s.subscribers).find((sub) => sub.id === claims?.subscriberId)?.email).toBe(mail.to);
      expect(claims !== null && hashListed(claims.hash, await unsubscribeHashOf(c, claims.subscriberId))).toBe(true);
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

  it('T-270: a link outlives its key: a new first key adds a hash, the older ones stay (newest 8), two senders at once add one', async () => {
    const s = await setup();
    const { c } = s;
    const updateId = uuidv7();
    await app.tenant(c.orgId, async ({ query }) =>
      query("INSERT INTO status_updates (org_id, id, page_id, state, message) VALUES ($1, $2, $3, 'investigating', 'x')", [c.orgId, updateId, s.pageId]),
    );
    const sent: MailMessage[] = [];
    const mailer = {
      send: (message: MailMessage) => {
        sent.push(message);
        return Promise.resolve({ status: 'sent' as const, messageId: message.messageId ?? '', kind: 'notification' as const });
      },
    };
    const sender = (keys: Buffer[]) => new StatusMailSender({ app, logger: memoryLogger(), mailer, links: { keys, publicUrl: LINKS.publicUrl }, messageIdDomain: 'notify.example.test' });
    const subscriberId = s.subscribers.all.id;
    const row = (): TakenStatusRow => ({
      orgId: c.orgId,
      id: '1',
      kind: 'status_email',
      message: { kind: 'status_delivery', payload: { v: 1, source: 'delivery', parent: '1', pageId: s.pageId, subscriberId, subject: { type: 'update', updateId } } },
      attempts: 0,
      maxAttempts: 5,
      createdAtMs: Date.now(),
      dueAtMs: null,
      nowMs: Date.now(),
    });
    const signal = new AbortController().signal;
    const linkOf = (mail: MailMessage | undefined) => readLinkV2(/subscription\?unsubscribe=(\S+)/.exec(mail?.text ?? '')?.[1], 'unsubscribe');
    const listed = async (mail: MailMessage | undefined): Promise<boolean> => {
      const link = linkOf(mail);
      return link !== null && hashListed(link.hash, await unsubscribeHashOf(c, subscriberId));
    };
    const size = async (): Promise<number> => (await unsubscribeHashOf(c, subscriberId)).length;
    // One mail after the other, a few milliseconds apart: the newest are kept by created_at (milliseconds).
    const send = async (keys: Buffer[]): Promise<void> => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(await sender(keys).handle(row(), signal)).toEqual({ kind: 'sent' });
    };

    const [k1, ...later] = Array.from({ length: 9 }, () => randomBytes(32));
    if (k1 === undefined) throw new Error('no key');
    // two senders at once and a retry: one hash, one token in every mail
    await Promise.all([sender([k1]).handle(row(), signal), sender([k1]).handle(row(), signal)]);
    await send([k1]);
    expect(sent).toHaveLength(3);
    expect(new Set(sent.map((mail) => linkOf(mail)?.hash.toString('hex'))).size).toBe(1);
    expect(await size()).toBe(1);
    const first = sent[0];
    expect(await listed(first)).toBe(true);
    // a new first key (k1 kept for a while, then gone): a second hash; the link of k1 is still listed
    await send([later[0] ?? k1, k1]);
    await send([later[0] ?? k1]);
    expect(await size()).toBe(2);
    expect(await listed(first)).toBe(true);
    expect(await listed(sent.at(-1))).toBe(true);
    // up to 8 keys are kept; the ninth pushes the oldest out
    for (const key of later.slice(1, 7)) await send([key]);
    expect(await size()).toBe(UNSUBSCRIBE_HASHES);
    expect(await listed(first)).toBe(true);
    const second = sent[3];
    await send([later[7] ?? k1]);
    expect(await size()).toBe(UNSUBSCRIBE_HASHES);
    expect(await listed(first)).toBe(false);
    expect(await listed(second)).toBe(true);
    expect(await listed(sent.at(-1))).toBe(true);
    // the other subscribers got no hash: nothing was mailed to them
    expect(await unsubscribeHashOf(c, s.subscribers.x.id)).toEqual([]);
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
      expect(mail.text).toMatch(/subscription\?unsubscribe=v2\./);
    }
    // a subscriber confirmed after the announcement still gets it at the next pass, nobody else again
    await app.tenant(c.orgId, async ({ query }) => query('UPDATE subscribers SET confirmed_at = now() WHERE org_id = $1 AND id = $2', [c.orgId, s.subscribers.unconfirmed.id]));
    expect((await sweep()).written).toBe(1);
    await run.drain(c);
    expect(to(run.sent, s)).toEqual(['all', 'unconfirmed', 'x']);
  });
});

describe('status page Telegram and webhook subscribers (T-381)', () => {
  const KEYRING = parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`);
  const TOKEN = `123456:${'A'.repeat(35)}`;
  let server: Server;
  let base = '';
  const received: { headers: IncomingMessage['headers']; body: string }[] = [];

  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
      request.on('end', () => {
        received.push({ headers: request.headers, body });
        response.statusCode = 204;
        response.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    received.length = 0;
  });

  /** Loopback is allowed by the policy of this test only (production refuses it, subscribers.test.ts). */
  const webhook = () => ({
    http: {
      dns: { query: () => Promise.reject(new Error('no names here')) },
      policy: createNetworkPolicy({ addresses: { kind: 'allow_list', cidrs: ['127.0.0.1/32'] }, denyCidrs: [], ports: 'any' }),
      families: [4] as const,
      schemes: ['http:'] as const,
      timeoutMs: 2000,
    },
    keyring: KEYRING,
  });
  function telegram() {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const fetch: TelegramFetch = (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) as Record<string, unknown> });
      return Promise.resolve(new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }));
    };
    return { calls, sender: { botToken: TOKEN, fetch } };
  }
  /** The signature of a POST verifies under `secret` only (the same check as the webhook channel's receivers). */
  function signedWith(got: { headers: IncomingMessage['headers']; body: string } | undefined, secret: string): boolean {
    const header = got?.headers['x-dozor-signature'];
    const t = typeof header === 'string' ? Number(/(?:^|,)t=(\d+)/.exec(header)?.[1]) : Number.NaN;
    const deliveryId = got?.headers['x-dozor-delivery'];
    if (!Number.isSafeInteger(t) || typeof deliveryId !== 'string') return false;
    const canonical = webhookCanonicalString({ timestampSec: t, deliveryId, body: got?.body ?? '' });
    return canonical.ok && verifyWebhook({ header, canonical: canonical.canonical, secrets: [new Secret(secret)], nowSec: Math.floor(Date.now() / 1000), toleranceSec: 300 });
  }

  it('an update reaches the confirmed chat and URL once each, beside the mail; a pending /start row and a stopped chat get nothing', async () => {
    const s = await setup();
    const { c } = s;
    const ids = { chat: uuidv7(), pending: uuidv7(), stopped: uuidv7(), hook: uuidv7() };
    const updateId = uuidv7();
    const hookIssued = Date.now() - HOUR;
    await app.tenant(c.orgId, async ({ query }) => {
      const add = (id: string, type: string, value: string, confirmed: Date | null) =>
        query('INSERT INTO subscribers (org_id, id, page_id, type, value, component_ids, confirmed_at) VALUES ($1, $2, $3, $4, $5, $6::uuid[], $7)', [c.orgId, id, s.pageId, type, value, [], confirmed]);
      await add(ids.chat, 'telegram', '987654321', new Date());
      // As the API writes a Telegram subscription before /start (apps/api/src/modules/public/telegram.ts): unconfirmed, no chat yet.
      await add(ids.pending, 'telegram', `pending:${ids.pending}`, null);
      await add(ids.stopped, 'telegram', '123456789', new Date(Date.now() - HOUR));
      await query('UPDATE subscribers SET unsubscribed_at = now() WHERE org_id = $1 AND id = $2', [c.orgId, ids.stopped]);
      await add(ids.hook, 'webhook', `${base}/hook`, new Date());
      // as the API leaves a confirmed URL: the issue time of its confirming request (the secret's input)
      const hookRef = { orgId: c.orgId, pageId: s.pageId, subscriberId: ids.hook };
      await query('UPDATE subscribers SET confirm_hash = $3, confirm_issued_at = $4 WHERE org_id = $1 AND id = $2', [c.orgId, ids.hook, webhookConfirmLink(KEYS, hookRef, hookIssued).hash, new Date(hookIssued)]);
      await query("INSERT INTO status_updates (org_id, id, page_id, state, message) VALUES ($1, $2, $3, 'identified', 'Смотрим')", [c.orgId, updateId, s.pageId]);
      await query("INSERT INTO outbox (org_id, kind, payload) VALUES ($1, 'status_email', $2::jsonb)", [c.orgId, JSON.stringify({ v: 1, source: 'status_update', pageId: s.pageId, updateId })]);
    });
    const tg = telegram();
    const run = instances({ telegram: tg.sender, webhook: webhook() });
    await run.drain(c);
    expect(to(run.sent, s)).toEqual(['all', 'x', 'y']);
    // Telegram: one plain-text message to the confirmed chat with its unsubscribe link, no parse mode
    expect(tg.calls.map((call) => call.body['chat_id'])).toEqual(['987654321']);
    expect(tg.calls[0]?.body['parse_mode']).toBeUndefined();
    const link = /Отписаться: https:\/\/status\.example\.test\/[a-z0-9-]+\/subscription\?unsubscribe=(\S+)/.exec(String(tg.calls[0]?.body['text']));
    const claims = readLinkV2(link?.[1], 'unsubscribe');
    expect(claims?.subscriberId).toBe(ids.chat);
    expect(claims !== null && hashListed(claims.hash, await unsubscribeHashOf(c, ids.chat))).toBe(true);
    // Webhook: one POST, signed with the subscriber's own secret
    expect(received).toHaveLength(1);
    expect(received[0]?.headers['x-dozor-event']).toBe('status.update');
    expect(signedWith(received[0], statusWebhookSecret(KEYRING, { orgId: c.orgId, pageId: s.pageId, subscriberId: ids.hook, confirmIssuedAtMs: hookIssued }).expose())).toBe(true);
    expect(signedWith(received[0], statusWebhookSecret(KEYRING, { orgId: c.orgId, pageId: s.pageId, subscriberId: ids.chat, confirmIssuedAtMs: hookIssued }).expose())).toBe(false);
    const body = JSON.parse(received[0]?.body ?? '{}') as Record<string, unknown>;
    expect(body).toMatchObject({ event: 'status.update', page: { name: 'Acme' } });
    expect(received[0]?.body).not.toContain('signing_secret');
    // The parent and five children (three mails, one chat, one URL), all sent; no child for the pending or the stopped row
    const rows = await app.tenant(c.orgId, async ({ query }) => query("SELECT status, payload FROM outbox WHERE kind = 'status_email' ORDER BY id"));
    expect(rows.map((row) => row['status'])).toEqual(Array.from({ length: 6 }, () => 'sent'));
    const children = rows.map((row) => readStatusMessage(row['payload'])).flatMap((m) => (m?.kind === 'status_delivery' ? [m.payload.subscriberId] : []));
    expect(children).toHaveLength(5);
    expect(children).toEqual(expect.arrayContaining([ids.chat, ids.hook]));
    expect(children).not.toContain(ids.pending);
    expect(children).not.toContain(ids.stopped);
    // the log carries keys and codes only: no chat id, no URL, no text
    expect(JSON.stringify(run.logger.lines)).not.toMatch(/987654321|127\.0\.0\.1|Смотрим/);
  });

  it('a webhook confirmation as the API writes it: the token the API stored, the secret; an older request is cancelled unsent', async () => {
    const s = await setup();
    const { c } = s;
    const id = uuidv7();
    const ref = { orgId: c.orgId, pageId: s.pageId, subscriberId: id };
    const older = Date.now() - 60_000;
    const issuedAt = Date.now() - 1_000;
    const row = (at: number) => JSON.stringify({ v: 1, source: 'delivery', parent: `subscription:${id}:${String(at)}`, pageId: s.pageId, subscriberId: id, subject: { type: 'webhook_confirm', issuedAt: at } });
    await app.tenant(c.orgId, async ({ query }) => {
      // As apps/api/src/modules/public/public.controller.ts (#webhook) writes it: the hash of the newest token and its issue time, one row each request
      await query("INSERT INTO subscribers (org_id, id, page_id, type, value, component_ids) VALUES ($1, $2, $3, 'webhook', $4, '{}'::uuid[])", [c.orgId, id, s.pageId, `${base}/confirm-me`]);
      await query('UPDATE subscribers SET confirm_hash = $3, confirm_issued_at = $4 WHERE org_id = $1 AND id = $2', [c.orgId, id, webhookConfirmLink(KEYS, ref, issuedAt).hash, new Date(issuedAt)]);
      await query("INSERT INTO outbox (org_id, kind, payload) VALUES ($1, 'status_email', $2::jsonb), ($1, 'status_email', $3::jsonb)", [c.orgId, row(older), row(issuedAt)]);
    });
    const run = instances({ webhook: webhook() });
    await run.drain(c);
    expect(run.sent).toEqual([]);
    expect(received).toHaveLength(1);
    expect(received[0]?.headers['x-dozor-event']).toBe('subscription.confirm');
    const body = JSON.parse(received[0]?.body ?? '{}') as { confirm?: { token?: string; url?: string }; signing_secret?: string };
    const secret = statusWebhookSecret(KEYRING, { ...ref, confirmIssuedAtMs: issuedAt }).expose();
    expect(body.signing_secret).toBe(secret);
    expect(signedWith(received[0], secret)).toBe(true);
    // the token the API checks at /subscriptions/confirm: its hash is the stored one
    const claims = readLinkV2(body.confirm?.token, 'confirm');
    expect(claims?.subscriberId).toBe(id);
    const [stored] = await app.tenant(c.orgId, async ({ query }) => query('SELECT confirm_hash FROM subscribers WHERE org_id = $1 AND id = $2', [c.orgId, id]));
    expect(claims !== null && hashListed(claims.hash, [stored?.['confirm_hash']])).toBe(true);
    expect(body.confirm?.url).toBe(`https://status.example.test/${s.slug}/subscription?confirm=${body.confirm?.token ?? ''}`);
    // the older request is final without a POST; neither the secret nor the token is in the outbox or the log
    const rows = await app.tenant(c.orgId, async ({ query }) => query("SELECT status, payload::text AS payload FROM outbox WHERE kind = 'status_email' ORDER BY id"));
    expect(rows.map((r) => r['status'])).toEqual(['expired', 'sent']);
    expect(JSON.stringify(rows)).not.toContain(secret);
    expect(JSON.stringify(rows)).not.toContain(body.confirm?.token ?? 'no token');
    expect(JSON.stringify(run.logger.lines)).not.toContain(secret);
  });
});
