// Unit tests of the Telegram and webhook subscribers of status pages (T-381): payloads, the Telegram text, the sender of one message
// against a fake database, a fake Telegram and a local webhook receiver (loopback allowed only by the policy of this test).
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createNetworkPolicy } from '@dozor/checkers/cloud';
import { webhookCanonicalString } from '@dozor/core/notify';
import { verifyWebhook } from '@dozor/crypto/hmac';
import { parseKeyring, statusWebhookSecret } from '@dozor/crypto/keyring';
import { Secret } from '@dozor/crypto/redact';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { TakenStatusRow } from '../core/consumer.ts';
import { fakeQuery, fakeTenant, memoryLogger } from '../core/fakes.test-support.ts';
import type { TelegramFetch } from '../telegram/api.ts';
import { CHILDREN_SQL, writeStatusChildren } from './children.ts';
import { unsubscribeLink, webhookConfirmLink } from './links.ts';
import { StatusMailSender, type StatusMailOptions } from './mail.ts';
import { readStatusMessage, type StatusDelivery, StatusSubjectSchema } from './payload.ts';
import { cutUnits, maintenanceTexts, TELEGRAM_MAX_TEXT, updateTexts, webhookBody } from './render.ts';

const NOW = Date.UTC(2026, 11, 23, 12, 0, 0);
const ORG = '01890000-0000-7000-8000-000000000001';
const PAGE = '01890000-0000-7000-8000-000000000002';
const SUB = '01890000-0000-7000-8000-000000000003';
const UPDATE = '01890000-0000-7000-8000-000000000004';
const KEYS = [randomBytes(32)];
const LINKS = { keys: KEYS, publicUrl: 'https://status.example.test' };
const KEYRING = parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`);
const TOKEN = `123456:${'A'.repeat(35)}`;
const CHAT = '987654321';
const ISSUED = NOW - 5_000;
const signal = new AbortController().signal;

const delivery = (subject: StatusDelivery['subject'] = { type: 'update', updateId: UPDATE }, parent = '17'): StatusDelivery => ({
  v: 1,
  source: 'delivery',
  parent,
  pageId: PAGE,
  subscriberId: SUB,
  subject,
});
const taken = (payload: StatusDelivery): TakenStatusRow => ({
  orgId: ORG,
  id: '42',
  kind: 'status_email',
  message: { kind: 'status_delivery', payload },
  attempts: 0,
  maxAttempts: 5,
  createdAtMs: NOW - 1000,
  dueAtMs: null,
  nowMs: NOW,
});
const confirmed = { confirmed_at: new Date(NOW - 86_400_000), unsubscribed_at: null, confirm_hash: null, confirm_issued_at: null };
const page = { name: 'Acme', slug: 'acme', options: {} };
const update = { state: 'identified', message: 'DB is slow', at: new Date(NOW - 60_000) };

interface Rows {
  readonly subscriber?: Record<string, unknown>;
  readonly page?: Record<string, unknown>;
  readonly update?: Record<string, unknown>;
}

function senderFor(rows: Rows, extra: Partial<StatusMailOptions> = {}) {
  const { query, statements } = fakeQuery(
    () => NOW,
    (sql) => {
      if (sql.includes('FROM subscribers')) return rows.subscriber === undefined ? [] : [rows.subscriber];
      if (sql.includes('FROM status_pages')) return rows.page === undefined ? [] : [rows.page];
      if (sql.includes('FROM status_updates')) return rows.update === undefined ? [] : [rows.update];
      if (sql.includes('timezone')) return [{ timezone: 'UTC' }];
      return undefined;
    },
  );
  const logger = memoryLogger();
  const sender = new StatusMailSender({ app: fakeTenant(query), logger, links: LINKS, ...extra });
  return { sender, statements, logger };
}

interface Call {
  readonly url: string;
  readonly body: Record<string, unknown>;
}

function fakeTelegram(answer: { status: number; body: unknown; retryAfter?: string } = { status: 200, body: { ok: true, result: { message_id: 1 } } }): { fetch: TelegramFetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetch: TelegramFetch = (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) as Record<string, unknown> });
    return Promise.resolve(new Response(JSON.stringify(answer.body), { status: answer.status, headers: answer.retryAfter === undefined ? {} : { 'retry-after': answer.retryAfter } }));
  };
  return { fetch, calls };
}

describe('payloads (T-381)', () => {
  it('reads the confirmation of a webhook subscriber; the fan-out can never write one', () => {
    const confirm = delivery({ type: 'webhook_confirm', issuedAt: ISSUED }, `subscription:${SUB}:${String(ISSUED)}`);
    expect(readStatusMessage(confirm)).toEqual({ kind: 'status_delivery', payload: confirm });
    const manage = delivery({ type: 'webhook_manage' }, `subscription:${SUB}:${String(NOW)}`);
    expect(readStatusMessage(manage)).toEqual({ kind: 'status_delivery', payload: manage });
    expect(StatusSubjectSchema.safeParse({ type: 'webhook_confirm', issuedAt: ISSUED }).success).toBe(false);
    expect(StatusSubjectSchema.safeParse({ type: 'webhook_manage' }).success).toBe(false);
    for (const bad of [
      delivery({ type: 'webhook_confirm', issuedAt: ISSUED }, `subscription:${SUB}:0`),
      delivery({ type: 'webhook_confirm', issuedAt: ISSUED }, `subscription:not-a-uuid:${String(ISSUED)}`),
      { ...delivery({ type: 'webhook_manage' }), parent: `other:${SUB}:1` },
      { ...delivery(), subject: { type: 'webhook_confirm' } },
      { ...delivery(), subject: { type: 'webhook_confirm', issuedAt: Number.NaN } },
      { ...delivery(), subject: { type: 'webhook_manage', issuedAt: ISSUED } },
      { ...delivery(), subject: { type: 'webhook_confirm', issuedAt: ISSUED, token: 'v2.x' } },
    ]) {
      expect(readStatusMessage(bad)).toBeNull();
    }
  });

  it('the fan-out writes rows for email, telegram and webhook subscribers, confirmed and not stopped only', async () => {
    expect(CHILDREN_SQL).toContain("s.type IN ('email', 'telegram', 'webhook')");
    expect(CHILDREN_SQL).toContain('s.confirmed_at IS NOT NULL AND s.unsubscribed_at IS NULL');
    const { query } = fakeQuery(() => NOW, (sql) => (sql === CHILDREN_SQL ? [{ n: 3 }] : undefined));
    expect(await writeStatusChildren(query, { orgId: ORG, parent: '17', pageId: PAGE, components: null, subject: { type: 'update', updateId: UPDATE } })).toBe(3);
    const subscription = { type: 'webhook_manage' } as unknown as Parameters<typeof writeStatusChildren>[1]['subject'];
    await expect(writeStatusChildren(query, { orgId: ORG, parent: '17', pageId: PAGE, components: null, subject: subscription })).rejects.toThrow();
  });
});

describe('the Telegram text', () => {
  const facts = { name: 'Acme', url: 'https://status.example.test/acme', unsubscribeUrl: 'https://status.example.test/acme/subscription?unsubscribe=t', timeZone: 'UTC' };

  it('names the unsubscribe link without the word mail; the mail keeps its wording', () => {
    const telegram = updateTexts(facts, { state: 'resolved', message: 'ok', atMs: NOW }, 'telegram');
    expect(telegram.text).toContain(`Отписаться: ${facts.unsubscribeUrl}`);
    expect(telegram.text).not.toContain('писем');
    expect(updateTexts(facts, { state: 'resolved', message: 'ok', atMs: NOW }).text).toContain(`Отписаться от писем: ${facts.unsubscribeUrl}`);
  });

  it('a long message is shortened so that the whole text fits one message, links and English included; astral characters are not split', () => {
    for (const unit of ['x', '😀', 'я']) {
      const message = unit.repeat(4000);
      const text = updateTexts({ ...facts, name: '😀'.repeat(120) }, { state: 'resolved', message, atMs: NOW }, 'telegram').text;
      expect(text.length).toBeLessThanOrEqual(TELEGRAM_MAX_TEXT);
      expect(text).toContain(facts.unsubscribeUrl);
      expect(text).toContain('Unsubscribe:');
      expect(text).toContain('…');
      expect(text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
      const window = maintenanceTexts(facts, { title: 'T', message, startsAtMs: NOW, endsAtMs: NOW + 1 }, 'telegram').text;
      expect(window.length).toBeLessThanOrEqual(TELEGRAM_MAX_TEXT);
      expect(window).toContain(facts.unsubscribeUrl);
    }
    // a short message is not touched
    expect(updateTexts(facts, { state: 'resolved', message: 'short', atMs: NOW }, 'telegram').text).toContain('\nshort\n');
  });

  it('cutUnits: exactly at the bound nothing is cut; one more is cut with an ellipsis; a pair is never halved', () => {
    expect(cutUnits('abc', 3)).toBe('abc');
    expect(cutUnits('abcd', 3)).toBe('ab…');
    expect(cutUnits('a😀b', 3)).toBe('a…');
    expect(cutUnits('abc', 1)).toBe('');
    expect(cutUnits('abc', 0)).toBe('');
  });
});

describe('a Telegram subscriber', () => {
  const subscriber = { ...confirmed, type: 'telegram', value: CHAT };

  it('gets the update as plain text in its private chat, with its lasting unsubscribe link (hash stored first)', async () => {
    const tg = fakeTelegram();
    const run = senderFor({ subscriber, page, update }, { telegram: { botToken: TOKEN, fetch: tg.fetch } });
    expect(await run.sender.handle(taken(delivery()), signal)).toEqual({ kind: 'sent' });
    expect(tg.calls).toHaveLength(1);
    expect(tg.calls[0]?.url).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`);
    const body = tg.calls[0]?.body ?? {};
    expect(body['chat_id']).toBe(CHAT);
    expect(body['parse_mode']).toBeUndefined();
    expect(body['link_preview_options']).toEqual({ is_disabled: true });
    const { token, hash } = unsubscribeLink(KEYS, ORG, PAGE, SUB);
    expect(String(body['text'])).toContain(`https://status.example.test/acme/subscription?unsubscribe=${token}`);
    expect(String(body['text'])).toContain('DB is slow');
    expect(run.statements.some((s) => s.sql.startsWith('INSERT INTO unsubscribe_links') && JSON.stringify(s.values) === JSON.stringify([ORG, SUB, hash]))).toBe(true);
  });

  it('markup in the customer text stays text (no parse mode)', async () => {
    const tg = fakeTelegram();
    const run = senderFor({ subscriber, page: { ...page, name: '<b>Acme</b>' }, update: { ...update, message: '<a href="x">y</a>' } }, { telegram: { botToken: TOKEN, fetch: tg.fetch } });
    await run.sender.handle(taken(delivery()), signal);
    expect(String(tg.calls[0]?.body['text'])).toContain('<a href="x">y</a>');
  });

  it('without the shared bot here: retried for another instance, nothing written, Telegram not called', async () => {
    const run = senderFor({ subscriber, page, update });
    expect(await run.sender.handle(taken(delivery()), signal)).toEqual({ kind: 'retry', reason: 'status.no_sender_telegram' });
    expect(run.statements.some((s) => /unsubscribe_links/.test(s.sql))).toBe(false);
  });

  it('a value that is not a private chat is never sent to', async () => {
    for (const value of ['-100123', '@channel', 'pending:x', '0']) {
      const tg = fakeTelegram();
      const run = senderFor({ subscriber: { ...subscriber, value }, page, update }, { telegram: { botToken: TOKEN, fetch: tg.fetch } });
      expect(await run.sender.handle(taken(delivery()), signal)).toEqual({ kind: 'failed', reason: 'status.telegram_value_malformed' });
      expect(tg.calls).toHaveLength(0);
    }
  });

  it('unconfirmed (a pending code), stopped or page off: cancelled, Telegram not called', async () => {
    for (const rows of [
      { subscriber: { ...subscriber, confirmed_at: null, value: `pending:${SUB}` }, page, update },
      { subscriber: { ...subscriber, unsubscribed_at: new Date(NOW - 1) }, page, update },
      { subscriber, page: { ...page, options: { subscriptions: false } }, update },
    ]) {
      const tg = fakeTelegram();
      const run = senderFor(rows, { telegram: { botToken: TOKEN, fetch: tg.fetch } });
      expect(await run.sender.handle(taken(delivery()), signal)).toEqual({ kind: 'cancelled', reason: 'recipient_gone' });
      expect(tg.calls).toHaveLength(0);
    }
  });

  it('outcomes: 429 waits as told, 5xx retries, a refused token waits, other 4xx fail', async () => {
    const outcome = async (status: number, body: unknown, retryAfter?: string) =>
      senderFor({ subscriber, page, update }, { telegram: { botToken: TOKEN, fetch: fakeTelegram({ status, body, ...(retryAfter === undefined ? {} : { retryAfter }) }).fetch } }).sender.handle(
        taken(delivery()),
        signal,
      );
    expect(await outcome(429, { ok: false, error_code: 429, parameters: { retry_after: 7 } })).toEqual({ kind: 'retry', reason: 'telegram.rate_limited', retryAfterMs: 7000 });
    expect((await outcome(502, { ok: false })).kind).toBe('retry');
    expect(await outcome(401, { ok: false, error_code: 401 })).toMatchObject({ kind: 'retry', reason: 'telegram.bot_token_invalid' });
    expect(await outcome(400, { ok: false, error_code: 400, description: 'Bad Request: message is too long' })).toEqual({ kind: 'failed', reason: 'telegram.status_400' });
  });

  it('the person blocked the bot: the subscription stops (INTERIM refused=stop); with keep it stays', async () => {
    const blocked = { status: 403, body: { ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' } };
    const stop = senderFor({ subscriber, page, update }, { telegram: { botToken: TOKEN, fetch: fakeTelegram(blocked).fetch } });
    expect(await stop.sender.handle(taken(delivery()), signal)).toEqual({ kind: 'failed', reason: 'telegram.bot_removed' });
    const stopped = stop.statements.filter((s) => s.sql.includes('UPDATE subscribers SET unsubscribed_at'));
    expect(stopped).toHaveLength(1);
    expect(stopped[0]?.values).toEqual([ORG, SUB, PAGE]);
    expect(stopped[0]?.sql).toContain("type = 'telegram'");
    const gone = senderFor({ subscriber, page, update }, { telegram: { botToken: TOKEN, fetch: fakeTelegram({ status: 400, body: { ok: false, description: 'Bad Request: chat not found' } }).fetch } });
    expect(await gone.sender.handle(taken(delivery()), signal)).toEqual({ kind: 'failed', reason: 'telegram.chat_not_found' });
    expect(gone.statements.some((s) => s.sql.includes('UPDATE subscribers SET unsubscribed_at'))).toBe(true);
    const keep = senderFor({ subscriber, page, update }, { telegram: { botToken: TOKEN, fetch: fakeTelegram(blocked).fetch }, telegramParams: { refused: 'keep' } });
    expect(await keep.sender.handle(taken(delivery()), signal)).toEqual({ kind: 'failed', reason: 'telegram.bot_removed' });
    expect(keep.statements.some((s) => s.sql.includes('UPDATE subscribers SET unsubscribed_at'))).toBe(false);
    // the log names neither the chat nor the token
    expect(JSON.stringify(stop.logger.lines)).not.toContain(CHAT);
    expect(JSON.stringify(stop.logger.lines)).not.toContain(TOKEN);
  });

  it('a malformed bot token or timeout is refused when the sender is made', () => {
    expect(() => new StatusMailSender({ app: fakeTenant(fakeQuery(() => NOW).query), logger: memoryLogger(), links: LINKS, telegram: { botToken: 'nope', fetch: fakeTelegram().fetch } })).toThrow(RangeError);
    expect(
      () => new StatusMailSender({ app: fakeTenant(fakeQuery(() => NOW).query), logger: memoryLogger(), links: LINKS, telegram: { botToken: TOKEN, fetch: fakeTelegram().fetch, timeoutMs: Number.NaN } }),
    ).toThrow(RangeError);
    expect(() => new StatusMailSender({ app: fakeTenant(fakeQuery(() => NOW).query), logger: memoryLogger(), links: LINKS, mailer: { send: () => Promise.reject(new Error('x')) } })).toThrow(RangeError);
  });
});

describe('a webhook subscriber', () => {
  let server: Server;
  let base = '';
  const received: { headers: IncomingMessage['headers']; body: string }[] = [];
  let answer = 204;

  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
      request.on('end', () => {
        received.push({ headers: request.headers, body });
        response.statusCode = answer;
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
    answer = 204;
  });

  const webhook = () => ({
    http: {
      dns: { query: () => Promise.reject(new Error('no names here')) },
      policy: createNetworkPolicy({ addresses: { kind: 'allow_list', cidrs: ['127.0.0.1/32'] }, denyCidrs: [], ports: 'any' }),
      families: [4] as const,
      schemes: ['http:'] as const,
      timeoutMs: 2000,
    },
    keyring: KEYRING,
    now: () => NOW,
  });
  // confirmed: the API keeps the hash and the issue time of the confirming request on the row (a stop clears both)
  const subscriber = () => ({ ...confirmed, type: 'webhook', value: `${base}/hook?x=1`, confirm_hash: webhookConfirmLink(KEYS, ORG, PAGE, SUB, ISSUED).hash, confirm_issued_at: new Date(ISSUED) });
  const verify = (got: { headers: IncomingMessage['headers']; body: string } | undefined, secret: string): boolean => {
    const header = got?.headers['x-dozor-signature'];
    const canonical = webhookCanonicalString({ timestampSec: Math.floor(NOW / 1000), deliveryId: 'dozor-42', body: got?.body ?? '' });
    return canonical.ok && verifyWebhook({ header, canonical: canonical.canonical, secrets: [new Secret(secret)], nowSec: Math.floor(NOW / 1000), toleranceSec: 300 });
  };
  const secret = (confirmIssuedAtMs = ISSUED) => statusWebhookSecret(KEYRING, { orgId: ORG, pageId: PAGE, subscriberId: SUB, confirmIssuedAtMs }).expose();

  it('an update is POSTed to its URL, signed like the webhook channel with the subscriber secret, with the unsubscribe token; no secret in it', async () => {
    const run = senderFor({ subscriber: subscriber(), page, update }, { webhook: webhook() });
    expect(await run.sender.handle(taken(delivery()), signal)).toEqual({ kind: 'sent' });
    expect(received).toHaveLength(1);
    const got = received[0];
    expect(got?.headers['x-dozor-delivery']).toBe('dozor-42');
    expect(got?.headers['x-dozor-event']).toBe('status.update');
    expect(got?.headers['content-type']).toBe('application/json');
    expect(verify(got, secret())).toBe(true);
    expect(verify(got, statusWebhookSecret(KEYRING, { orgId: ORG, pageId: PAGE, subscriberId: UPDATE, confirmIssuedAtMs: ISSUED }).expose())).toBe(false);
    const body = JSON.parse(got?.body ?? '{}') as Record<string, unknown>;
    const { token } = unsubscribeLink(KEYS, ORG, PAGE, SUB);
    expect(body).toMatchObject({ v: 1, delivery_id: 'dozor-42', event: 'status.update', page: { name: 'Acme', url: 'https://status.example.test/acme' }, unsubscribe: { token } });
    expect(body['update']).toEqual({ state: 'identified', message: 'DB is slow', at: new Date(NOW - 60_000).toISOString() });
    expect(got?.body).not.toContain(secret());
    expect(body['signing_secret']).toBeUndefined();
  });

  it('the confirmation carries the token of the request and the signing secret; a newer request or a stop voids it', async () => {
    const { token, hash } = webhookConfirmLink(KEYS, ORG, PAGE, SUB, ISSUED);
    const pending = { ...subscriber(), confirmed_at: null, confirm_hash: hash, confirm_issued_at: new Date(ISSUED) };
    const payload = delivery({ type: 'webhook_confirm', issuedAt: ISSUED }, `subscription:${SUB}:${String(ISSUED)}`);
    const run = senderFor({ subscriber: pending, page }, { webhook: webhook() });
    expect(await run.sender.handle(taken(payload), signal)).toEqual({ kind: 'sent' });
    const got = received[0];
    expect(got?.headers['x-dozor-event']).toBe('subscription.confirm');
    expect(verify(got, secret())).toBe(true);
    const body = JSON.parse(got?.body ?? '{}') as Record<string, unknown>;
    expect(body).toMatchObject({ event: 'subscription.confirm', confirm: { token, url: `https://status.example.test/acme/subscription?confirm=${token}` }, signing_secret: secret() });
    // the token and the secret are never written anywhere
    expect(JSON.stringify(run.statements)).not.toContain(token.split('.')[2] ?? 'x');
    expect(JSON.stringify(run.statements)).not.toContain(secret());
    expect(JSON.stringify(run.logger.lines)).not.toContain(secret());
    received.length = 0;
    for (const voided of [
      { ...pending, confirm_hash: webhookConfirmLink(KEYS, ORG, PAGE, SUB, ISSUED + 1).hash, confirm_issued_at: new Date(ISSUED + 1) },
      { ...pending, confirm_hash: null, confirm_issued_at: null },
      { ...pending, confirm_issued_at: new Date(ISSUED + 1) },
      { ...pending, confirmed_at: new Date(NOW - 1) },
    ]) {
      expect(await senderFor({ subscriber: voided, page }, { webhook: webhook() }).sender.handle(taken(payload), signal)).toEqual({ kind: 'cancelled', reason: 'subject_gone' });
    }
    // another first key (the worker's differs from the API's): the hash does not match, nothing is sent
    const otherKey = new StatusMailSender({ app: fakeTenant(fakeQuery(() => NOW, (sql) => (sql.includes('FROM subscribers') ? [pending] : sql.includes('FROM status_pages') ? [page] : undefined)).query), logger: memoryLogger(), links: { ...LINKS, keys: [randomBytes(32)] }, webhook: webhook() });
    expect(await otherKey.handle(taken(payload), signal)).toEqual({ kind: 'cancelled', reason: 'subject_gone' });
    expect(received).toHaveLength(0);
  });

  it('a confirmed URL asking again gets its secret again; manage of a pending or stopped one is not sent', async () => {
    const payload = delivery({ type: 'webhook_manage' }, `subscription:${SUB}:${String(NOW)}`);
    expect(await senderFor({ subscriber: subscriber(), page }, { webhook: webhook() }).sender.handle(taken(payload), signal)).toEqual({ kind: 'sent' });
    expect(JSON.parse(received[0]?.body ?? '{}')).toMatchObject({ event: 'subscription.active', signing_secret: secret() });
    for (const sub of [{ ...subscriber(), confirmed_at: null }, { ...subscriber(), unsubscribed_at: new Date(NOW - 1) }]) {
      expect(await senderFor({ subscriber: sub, page }, { webhook: webhook() }).sender.handle(taken(payload), signal)).toEqual({ kind: 'cancelled', reason: 'recipient_gone' });
    }
    // a confirmation of a subscriber of another type is never sent
    expect(await senderFor({ subscriber: { ...subscriber(), type: 'email' }, page }, { webhook: webhook() }).sender.handle(taken(payload), signal)).toEqual({ kind: 'cancelled', reason: 'recipient_gone' });
  });

  it('review I-2: the secret is of the confirming request: a URL subscribed again (stop, new request, confirm) gets a new one', async () => {
    const again = ISSUED + 3_600_000;
    const resubscribed = { ...subscriber(), confirm_hash: webhookConfirmLink(KEYS, ORG, PAGE, SUB, again).hash, confirm_issued_at: new Date(again) };
    expect(secret(again)).not.toBe(secret());
    expect(await senderFor({ subscriber: resubscribed, page, update }, { webhook: webhook() }).sender.handle(taken(delivery()), signal)).toEqual({ kind: 'sent' });
    expect(verify(received[0], secret(again))).toBe(true);
    // the secret of the first subscription no longer verifies
    expect(verify(received[0], secret())).toBe(false);
    // a confirmed URL without the issue time (not written by the API) is never signed with a guessable secret
    received.length = 0;
    const unkeyed = { ...subscriber(), confirm_hash: null, confirm_issued_at: null };
    expect(await senderFor({ subscriber: unkeyed, page, update }, { webhook: webhook() }).sender.handle(taken(delivery()), signal)).toEqual({ kind: 'failed', reason: 'status.webhook_unkeyed' });
    expect(await senderFor({ subscriber: unkeyed, page }, { webhook: webhook() }).sender.handle(taken(delivery({ type: 'webhook_manage' }, `subscription:${SUB}:${String(NOW)}`)), signal)).toEqual({ kind: 'failed', reason: 'status.webhook_unkeyed' });
    expect(received).toHaveLength(0);
  });

  it('outcomes as the webhook channel: 5xx retries, 4xx fails, a forbidden address fails without a request', async () => {
    answer = 503;
    expect((await senderFor({ subscriber: subscriber(), page, update }, { webhook: webhook() }).sender.handle(taken(delivery()), signal)).kind).toBe('retry');
    answer = 410;
    expect(await senderFor({ subscriber: subscriber(), page, update }, { webhook: webhook() }).sender.handle(taken(delivery()), signal)).toEqual({ kind: 'failed', reason: 'webhook.status_410' });
    received.length = 0;
    const internal = { ...subscriber(), value: 'http://10.0.0.5/hook' };
    expect(await senderFor({ subscriber: internal, page, update }, { webhook: webhook() }).sender.handle(taken(delivery()), signal)).toEqual({ kind: 'failed', reason: 'webhook.address_forbidden' });
    const metadata = { ...subscriber(), value: 'http://169.254.169.254/latest' };
    expect((await senderFor({ subscriber: metadata, page, update }, { webhook: webhook() }).sender.handle(taken(delivery()), signal)).kind).toBe('failed');
    expect(received).toHaveLength(0);
  });

  it('without the webhook settings here: retried for another instance, nothing written', async () => {
    const run = senderFor({ subscriber: subscriber(), page, update });
    expect(await run.sender.handle(taken(delivery()), signal)).toEqual({ kind: 'retry', reason: 'status.no_sender_webhook' });
    expect(run.statements.some((s) => /unsubscribe_links/.test(s.sql))).toBe(false);
  });

  it('webhookBody: customer text is JSON, the page name one safe line', () => {
    const body = JSON.parse(
      webhookBody('dozor-1', NOW, { name: 'A\u202Ecme\r\nX', url: 'u' }, { token: 't', url: 'v' }, { event: 'status.maintenance', maintenance: { title: 'T\nx', message: 'm\u0000', startsAtMs: NOW, endsAtMs: NOW + 1 } }),
    ) as { page: { name: string }; maintenance: { title: string; message: string } };
    expect(body.page.name).not.toMatch(/[\r\n\u202E]/);
    expect(body.maintenance.title).not.toMatch(/\n/);
    expect(body.maintenance.message).not.toContain('\u0000');
  });
});
