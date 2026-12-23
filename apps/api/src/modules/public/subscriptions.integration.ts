// Status page subscriptions by Telegram and webhook over HTTP against the real database of a slot (T-381). Telegram: the subscribe
// answer's link, `/start <code>` on the shared bot's webhook (the telegram module hands it to public/telegram.ts) confirms the private
// chat once, before the expiry, within the cap; groups, forwards and other chats are refused; a chat asking again takes its newer
// choice; the unsubscribe link stops it. Webhook: the subscribe writes the row and its confirmation POST to the outbox in one
// transaction, the token the worker makes confirms on the public route, the worker's unsubscribe link stops it; a confirmed URL asking
// again is told again (manage). Both count toward SUBSCRIBERS_PER_PAGE and have a limit per chat or host.
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { Global, type INestApplication, Module } from '@nestjs/common';
import { parseKeyring } from '@dozor/crypto/keyring';
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { KEEP_UNSUBSCRIBE_HASH, UNSUBSCRIBE_HASHES, unsubscribeLink, webhookConfirmLink } from '../../../../worker/src/notifier/status/links.ts';
import { readStatusMessage } from '../../../../worker/src/notifier/status/payload.ts';
import { appDatabase, type Company, createCompany, createPerson, KEY } from '../../../test/support.ts';
import { createApi } from '../../app/bootstrap.ts';
import type { ApiDatabase } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import { telegramModule } from '../telegram/module.ts';
import { SECRET_HEADER } from '../telegram/secret.ts';
import { REALTIME, type Realtime } from '../ws/module.ts';
import type { SubscriptionMailer } from './mail.ts';
import { publicModule } from './module.ts';
import { TELEGRAM_CONFIRM_TTL_SECONDS } from './telegram.ts';

interface Answer {
  readonly status: number;
  readonly text: string;
  readonly body: Record<string, unknown> & { error?: { code: string; field?: string } };
}

const CAP = 3;
const SECRET = 'dz_tg_status_subscriptions_0123456789abcdef';
const BOT = 'dozor_status_bot';
const LINK_KEYS = [randomBytes(32)];
const PUBLIC_URL = 'https://status.example.test';
const noMail: SubscriptionMailer = { send: () => undefined };
const logs: string[] = [];

const spy: Realtime = {
  publish: () => undefined,
  withCommit: () => Promise.reject(new Error('not used')),
  publishCommitted: () => undefined,
  accessChanged: () => undefined,
  sessionEnded: () => undefined,
};

@Global()
@Module({ providers: [{ provide: REALTIME, useValue: spy }], exports: [REALTIME] })
class RealtimeSpy {}

let db: ApiDatabase;
let app: INestApplication;
let base = '';
let bare: INestApplication;
let bareBase = '';
let nowMs = Math.floor(Date.now() / 1000) * 1000;
let company: Company;
/** Private chat ids of this file. */
let nextChat = 7_100_000_000 + Math.floor(Math.random() * 1_000_000) * 100;
const newChat = (): number => (nextChat += 1);

async function start(settings: { telegramBot: string | null }, telegram: boolean): Promise<{ app: INestApplication; base: string }> {
  const started = await createApi({
    database: db,
    keyring: parseKeyring(KEY),
    logger: createLogger((_level, line) => logs.push(line)),
    clock: () => new Date(nowMs),
    modules: [
      { name: 'realtime-spy', module: RealtimeSpy },
      ...(telegram ? [telegramModule(() => ({ sharedBotSecret: SECRET, legacyCallbackKeys: [], botUsername: BOT }))] : []),
      {
        name: 'public',
        module: publicModule({
          settings: { linkKeys: LINK_KEYS, publicUrl: PUBLIC_URL, smtp: null, ...settings },
          mailer: noMail,
          subscribersPerPage: CAP,
          limits: { address: { limit: 10_000, windowMs: 60_000 }, email: { limit: 100, windowMs: 60_000 }, telegramChat: { limit: 4, windowMs: 3_600_000 }, webhookHost: { limit: 4, windowMs: 3_600_000 }, webhookHostAll: { limit: 6, windowMs: 3_600_000 } },
        }),
      },
    ],
  });
  await started.listen(0, '127.0.0.1');
  return { app: started, base: (await started.getUrl()).replace('[::1]', '127.0.0.1') };
}

async function post(path: string, body: unknown, at = base): Promise<Answer> {
  const response = await fetch(`${at}/public/v1/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, text, body: text === '' ? {} : (JSON.parse(text) as Answer['body']) };
}

async function addPage(components = 0): Promise<{ id: string; slug: string; components: string[] }> {
  const id = uuidv7();
  const slug = `sub-${randomUUID().slice(0, 8)}`;
  const ids = Array.from({ length: components }, () => uuidv7());
  await db.tenant(company.orgId, async ({ query, orgId }) => {
    await query(`INSERT INTO status_pages (org_id, id, name, slug, options) VALUES ($1, $2, 'Acme Status', $3, '{}'::jsonb)`, [orgId, id, slug]);
    for (const [position, component] of ids.entries()) {
      await query(`INSERT INTO status_components (org_id, id, page_id, name, position) VALUES ($1, $2, $3, $4, $5)`, [orgId, component, id, `C${String(position)}`, position]);
    }
  });
  return { id, slug, components: ids };
}

const q = (sql: string, values: unknown[]): Promise<Record<string, unknown>[]> => db.tenant(company.orgId, ({ query }) => query(sql, values));

/** The subscribers of a page by type. */
const rowsOf = (pageId: string, type: string) =>
  q('SELECT id, value, component_ids, confirmed_at, unsubscribed_at, confirm_hash, confirm_issued_at FROM subscribers WHERE org_id = $1 AND page_id = $2 AND type = $3 ORDER BY created_at, id', [
    company.orgId,
    pageId,
    type,
  ]);

/** An update of Telegram on the shared bot's webhook. */
async function start_(text: string, chat: { id: number; type: string }, extra: { from?: { id: number; is_bot?: boolean; language_code?: string }; fields?: Record<string, unknown> } = {}): Promise<Answer> {
  const from = extra.from ?? { id: chat.id, is_bot: false, language_code: 'ru' };
  const response = await fetch(`${base}/api/v1/telegram/webhook/shared`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [SECRET_HEADER]: SECRET },
    body: JSON.stringify({ update_id: Math.floor(Math.random() * 1e9), message: { message_id: 1, date: 1, chat, from, text, ...extra.fields } }),
  });
  const raw = await response.text();
  return { status: response.status, text: raw, body: raw === '' ? {} : (JSON.parse(raw) as Answer['body']) };
}

const privateChat = (id: number) => ({ id, type: 'private' });

/** Subscribes by Telegram and returns the code of the link. */
async function telegramCode(slug: string, componentIds: string[] = []): Promise<string> {
  const answer = await post(`${slug}/subscribe`, { type: 'telegram', component_ids: componentIds });
  expect(answer.status, answer.text).toBe(202);
  const url = new URL(String(answer.body['confirm_url']));
  expect(`${url.origin}${url.pathname}`).toBe(`https://t.me/${BOT}`);
  return url.searchParams.get('start') ?? '';
}

/** Keeps the worker's unsubscribe hash (as a sent message does) and returns its token. */
async function sentUnsubscribeToken(pageId: string, subscriberId: string): Promise<string> {
  const link = unsubscribeLink(LINK_KEYS, company.orgId, pageId, subscriberId);
  const [insert, prune] = KEEP_UNSUBSCRIBE_HASH;
  await q(insert, [company.orgId, subscriberId, link.hash]);
  await q(prune, [company.orgId, subscriberId, link.hash, UNSUBSCRIBE_HASHES]);
  return link.token;
}

beforeAll(async () => {
  db = appDatabase();
  company = await createCompany(db, await createPerson(db));
  ({ app, base } = await start({ telegramBot: BOT }, true));
  ({ app: bare, base: bareBase } = await start({ telegramBot: null }, false));
});

afterAll(async () => {
  await app.close();
  await bare.close();
  await db.close();
});

beforeEach(() => {
  nowMs += 2000;
});

describe('Telegram', () => {
  it('subscribe answers the bot link; /start in the private chat confirms that chat once with the chosen components; the code is not logged', async () => {
    const page = await addPage(2);
    const component = page.components[1] ?? '';
    const code = await telegramCode(page.slug, [component.toUpperCase()]);
    expect(code).toMatch(/^[A-Za-z0-9_-]{60}$/);
    const [pending] = await rowsOf(page.id, 'telegram');
    expect(pending?.['value']).toBe(`pending:${String(pending?.['id'])}`);
    expect(pending?.['confirmed_at']).toBeNull();
    expect(pending?.['component_ids']).toEqual([component]);
    const chat = newChat();
    const answer = await start_(`/start ${code}`, privateChat(chat));
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({ method: 'sendMessage', chat_id: chat, text: 'Dozor: вы подписаны на обновления «Acme Status». Ссылка для отписки есть в каждом сообщении.' });
    const rows = await rowsOf(page.id, 'telegram');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.['value']).toBe(String(chat));
    expect(rows[0]?.['confirmed_at']).toBeInstanceOf(Date);
    expect(rows[0]?.['component_ids']).toEqual([component]);
    // used up: the same code again confirms nothing (also from another chat)
    expect((await start_(`/start ${code}`, privateChat(chat))).body['text']).toMatch(/недействительна/);
    expect((await start_(`/start@${BOT} ${code}`, privateChat(newChat()))).body['text']).toMatch(/недействительна/);
    expect(await rowsOf(page.id, 'telegram')).toHaveLength(1);
    expect(logs.join('\n')).not.toContain(code);
    expect(logs.join('\n')).not.toContain(String(chat));
  });

  it('a group, a forwarded post, a bot or another sender: nothing answered, the code stays usable; an English Telegram gets English', async () => {
    const page = await addPage();
    const code = await telegramCode(page.slug);
    const chat = newChat();
    for (const refused of [
      await start_(`/start@${BOT} ${code}`, { id: -1009000000001, type: 'supergroup' }, { from: { id: chat } }),
      await start_(`/start ${code}`, privateChat(chat), { fields: { forward_date: 1 } }),
      await start_(`/start ${code}`, privateChat(chat), { from: { id: chat, is_bot: true } }),
      await start_(`/start ${code}`, privateChat(chat), { from: { id: chat + 1 } }),
    ]) {
      expect(refused.status).toBe(200);
      expect(refused.body).toEqual({});
    }
    expect((await rowsOf(page.id, 'telegram'))[0]?.['confirmed_at']).toBeNull();
    const answer = await start_(`/start ${code}`, privateChat(chat), { from: { id: chat, language_code: 'en' } });
    expect(answer.body['text']).toBe('Dozor: you are subscribed to updates of "Acme Status". Every message has a link to unsubscribe.');
  });

  it('exactly at the expiry the code is refused and nothing is confirmed; a newer request deletes expired pending rows of the page', async () => {
    const page = await addPage();
    const code = await telegramCode(page.slug);
    nowMs += TELEGRAM_CONFIRM_TTL_SECONDS * 1000;
    expect((await start_(`/start ${code}`, privateChat(newChat()))).body['text']).toMatch(/устарела/);
    expect(await rowsOf(page.id, 'telegram')).toHaveLength(1);
    await telegramCode(page.slug);
    const rows = await rowsOf(page.id, 'telegram');
    expect(rows).toHaveLength(1);
    expect((rows[0]?.['confirm_issued_at'] as Date).getTime()).toBe(nowMs);
  });

  it('a subscribed chat asking again takes the newer choice and keeps one row; the unsubscribe link stops it; a new code subscribes it again', async () => {
    const page = await addPage(2);
    const chat = newChat();
    await start_(`/start ${await telegramCode(page.slug, [page.components[0] ?? ''])}`, privateChat(chat));
    const [first] = await rowsOf(page.id, 'telegram');
    const again = await start_(`/start ${await telegramCode(page.slug, [])}`, privateChat(chat));
    expect(again.body['text']).toMatch(/обновлена/);
    const rows = await rowsOf(page.id, 'telegram');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.['id']).toBe(first?.['id']);
    expect(rows[0]?.['component_ids']).toEqual([]);
    expect(rows[0]?.['confirmed_at']).toEqual(first?.['confirmed_at']);
    const token = await sentUnsubscribeToken(page.id, String(first?.['id']));
    expect((await post(`${page.slug}/subscriptions/unsubscribe`, { token })).status).toBe(200);
    expect((await rowsOf(page.id, 'telegram'))[0]?.['unsubscribed_at']).toBeInstanceOf(Date);
    const back = await start_(`/start ${await telegramCode(page.slug)}`, privateChat(chat));
    expect(back.body['text']).toMatch(/вы подписаны/);
    const after = await rowsOf(page.id, 'telegram');
    expect(after).toHaveLength(1);
    expect(after[0]?.['unsubscribed_at']).toBeNull();
    expect((after[0]?.['confirmed_at'] as Date).getTime()).toBe(nowMs);
  });

  it('a pending telegram row is never confirmed by the link route, and telegram codes are not link tokens', async () => {
    const page = await addPage();
    const code = await telegramCode(page.slug);
    const answer = await post(`${page.slug}/subscriptions/confirm`, { token: code });
    expect(answer.status).toBe(401);
    expect(answer.body.error?.code).toBe('token_invalid');
    // a v2-shaped token naming the pending row is refused too (its hash is of the bot code, and the route skips telegram rows)
    const [pending] = await rowsOf(page.id, 'telegram');
    const forged = webhookConfirmLink(LINK_KEYS, company.orgId, page.id, String(pending?.['id']), nowMs).token;
    expect((await post(`${page.slug}/subscriptions/confirm`, { token: forged })).body.error?.code).toBe('token_invalid');
    expect((await rowsOf(page.id, 'telegram'))[0]?.['confirmed_at']).toBeNull();
  });

  it('review I-4: a component removed while the code was open is dropped from the choice; none left: refused in the chat, no 5xx', async () => {
    const page = await addPage(3);
    const [c0 = '', c1 = '', c2 = ''] = page.components;
    const removeComponent = (id: string) => q('DELETE FROM status_components WHERE org_id = $1 AND id = $2', [company.orgId, id]);
    const some = await telegramCode(page.slug, [c0, c1]);
    const only = await telegramCode(page.slug, [c2]);
    await removeComponent(c0);
    await removeComponent(c2);
    const chat = newChat();
    const kept = await start_(`/start ${some}`, privateChat(chat));
    expect(kept.status, kept.text).toBe(200);
    expect(kept.body['text']).toMatch(/вы подписаны/);
    const confirmed = (await rowsOf(page.id, 'telegram')).filter((r) => r['value'] === String(chat));
    expect(confirmed.map((r) => r['component_ids'])).toEqual([[c1]]);
    // every chosen component is gone: never widened to the whole page; answered (200), nothing confirmed for that chat
    const other = newChat();
    const gone = await start_(`/start ${only}`, privateChat(other));
    expect(gone.status, gone.text).toBe(200);
    expect(gone.body['text']).toBe('Выбранных компонентов больше нет на странице статуса. Подпишитесь ещё раз.');
    expect((await rowsOf(page.id, 'telegram')).filter((r) => r['value'] === String(other))).toHaveLength(0);
  });

  it('two codes of one chat at once: one row, no error', async () => {
    const page = await addPage();
    const chat = newChat();
    const codes = [await telegramCode(page.slug), await telegramCode(page.slug)];
    const answers = await Promise.all(codes.map((code) => start_(`/start ${code}`, privateChat(chat))));
    expect(answers.map((a) => a.status)).toEqual([200, 200]);
    expect(answers.map((a) => String(a.body['text']).includes('вы подписаны')).sort()).toEqual([false, true]);
    const rows = await rowsOf(page.id, 'telegram');
    expect(rows.filter((row) => row['value'] === String(chat))).toHaveLength(1);
  });

  it('per chat: the fifth code of one chat within the window is refused before the database', async () => {
    const page = await addPage();
    const chat = newChat();
    for (let i = 0; i < 4; i += 1) await start_(`/start ${await telegramCode(page.slug)}`, privateChat(chat));
    const code = await telegramCode(page.slug);
    expect((await start_(`/start ${code}`, privateChat(chat))).body['text']).toMatch(/Слишком много попыток/);
    // the code itself is still good for another chat
    expect((await start_(`/start ${code}`, privateChat(newChat()))).body['text']).toMatch(/вы подписаны/);
  });

  it('without the shared bot: 503 unavailable; the value of the request is ignored; an unknown component is 400', async () => {
    const page = await addPage();
    const off = await post(`${page.slug}/subscribe`, { type: 'telegram', component_ids: [] }, bareBase);
    expect(off.status).toBe(503);
    expect(off.body.error?.code).toBe('unavailable');
    const typed = await post(`${page.slug}/subscribe`, { type: 'telegram', value: '123456789', component_ids: [] });
    expect(typed.status).toBe(202);
    expect((await rowsOf(page.id, 'telegram')).some((row) => row['value'] === '123456789')).toBe(false);
    const unknown = await post(`${page.slug}/subscribe`, { type: 'telegram', component_ids: [uuidv7()] });
    expect(unknown.status).toBe(400);
    expect(unknown.body.error?.field).toBe('body.component_ids');
  });
});

const hook = (): string => `https://hooks-${randomUUID().slice(0, 8)}.example.com/dozor`;

describe('webhook', () => {
  const outboxOf = (subscriberId: string) =>
    q("SELECT payload FROM outbox WHERE org_id = $1 AND kind = 'status_email' AND payload->>'subscriberId' = $2 ORDER BY id", [company.orgId, subscriberId]);

  it('subscribe writes the pending row and its confirmation POST to the outbox; the worker token confirms; the worker link stops it', async () => {
    const page = await addPage(1);
    const url = hook();
    const answer = await post(`${page.slug}/subscribe`, { type: 'webhook', value: `${url}#frag`, component_ids: page.components });
    expect(answer.status, answer.text).toBe(202);
    expect(answer.body).toEqual({ accepted: true });
    const [row] = await rowsOf(page.id, 'webhook');
    expect(row?.['value']).toBe(url);
    expect(row?.['confirmed_at']).toBeNull();
    const id = String(row?.['id']);
    const [outbox] = await outboxOf(id);
    const payload = outbox?.['payload'];
    expect(readStatusMessage(payload)).toEqual({
      kind: 'status_delivery',
      payload: { v: 1, source: 'delivery', parent: `subscription:${id}:${String(nowMs)}`, pageId: page.id, subscriberId: id, subject: { type: 'webhook_confirm', issuedAt: nowMs } },
    });
    // the worker makes the token from the ids and the time: its hash is the stored one
    const { token, hash } = webhookConfirmLink(LINK_KEYS, company.orgId, page.id, id, nowMs);
    expect(Buffer.from(row?.['confirm_hash'] as Uint8Array).equals(hash)).toBe(true);
    expect(JSON.stringify(payload)).not.toContain(token.split('.')[2] ?? 'x');
    nowMs += 1000;
    expect((await post(`${page.slug}/subscriptions/confirm`, { token })).status).toBe(200);
    expect((await rowsOf(page.id, 'webhook'))[0]?.['confirmed_at']).toBeInstanceOf(Date);
    const stop = await sentUnsubscribeToken(page.id, id);
    expect((await post(`${page.slug}/subscriptions/unsubscribe`, { token: stop })).status).toBe(200);
    expect((await rowsOf(page.id, 'webhook'))[0]?.['unsubscribed_at']).toBeInstanceOf(Date);
  });

  it('a newer request replaces the token (the older one is invalid); a confirmed URL asking again is told again (manage), nothing changes', async () => {
    const page = await addPage(1);
    const url = hook();
    await post(`${page.slug}/subscribe`, { type: 'webhook', value: url, component_ids: [] });
    const id = String((await rowsOf(page.id, 'webhook'))[0]?.['id']);
    const older = webhookConfirmLink(LINK_KEYS, company.orgId, page.id, id, nowMs).token;
    nowMs += 1000;
    await post(`${page.slug}/subscribe`, { type: 'webhook', value: url, component_ids: page.components });
    const newer = webhookConfirmLink(LINK_KEYS, company.orgId, page.id, id, nowMs).token;
    expect((await post(`${page.slug}/subscriptions/confirm`, { token: older })).body.error?.code).toBe('token_invalid');
    expect((await post(`${page.slug}/subscriptions/confirm`, { token: newer })).status).toBe(200);
    const confirmed = (await rowsOf(page.id, 'webhook'))[0];
    expect(confirmed?.['component_ids']).toEqual(page.components);
    nowMs += 1000;
    expect((await post(`${page.slug}/subscribe`, { type: 'webhook', value: url, component_ids: [] })).status).toBe(202);
    const after = (await rowsOf(page.id, 'webhook'))[0];
    expect(after?.['component_ids']).toEqual(page.components);
    expect(after?.['confirmed_at']).toEqual(confirmed?.['confirmed_at']);
    const subjects = (await outboxOf(id)).map((r) => readStatusMessage(r['payload'])).map((m) => (m?.kind === 'status_delivery' ? m.payload.subject.type : null));
    expect(subjects).toEqual(['webhook_confirm', 'webhook_confirm', 'webhook_manage']);
  });

  it('per page and host (4 here): the fifth request is 429 before anything is written; case and final dots count as one host', async () => {
    const page = await addPage();
    const host = `limit-${randomUUID().slice(0, 8)}.example.com`;
    const spellings = [host, `${host.toUpperCase()}.`, `${host}..`, host];
    for (const [i, spelt] of spellings.entries()) expect((await post(`${page.slug}/subscribe`, { type: 'webhook', value: `https://${spelt}/h${String(i)}`, component_ids: [] })).status).toBe(202);
    // stored in the normal form: lower case, no final dot
    expect((await rowsOf(page.id, 'webhook')).map((r) => r['value'])).toEqual(spellings.map((_, i) => `https://${host}/h${String(i)}`));
    const refused = await post(`${page.slug}/subscribe`, { type: 'webhook', value: `https://${host.toUpperCase()}./other`, component_ids: [] });
    expect(refused.status).toBe(429);
    expect(refused.body.error?.code).toBe('rate_limited');
    expect(await rowsOf(page.id, 'webhook')).toHaveLength(4);
    // another host on the same page is not counted
    expect((await post(`${page.slug}/subscribe`, { type: 'webhook', value: hook(), component_ids: [] })).status).toBe(202);
  });

  it('review I-1: one page flooding a shared host does not lock it out on another page; the ceiling on all pages (6 here) does', async () => {
    const [a, b, c] = [await addPage(), await addPage(), await addPage()];
    const host = `shared-${randomUUID().slice(0, 8)}.example.com`;
    const ask = (page: { slug: string }, i: number) => post(`${page.slug}/subscribe`, { type: 'webhook', value: `https://${host}/p${String(i)}`, component_ids: [] });
    for (let i = 0; i < 4; i += 1) expect((await ask(a, i)).status).toBe(202);
    // page A is at its own limit; its refusals do not spend the ceiling
    for (let i = 4; i < 8; i += 1) expect((await ask(a, i)).status).toBe(429);
    // page B still gets the host (the ceiling is at 4 of 6)
    expect((await ask(b, 0)).status).toBe(202);
    expect((await ask(b, 1)).status).toBe(202);
    // the ceiling: the seventh accepted request for the host on any page is refused, on page B and on a page that never asked
    expect((await ask(b, 2)).status).toBe(429);
    expect((await ask(c, 0)).status).toBe(429);
    expect(await rowsOf(b.id, 'webhook')).toHaveLength(2);
    expect(await rowsOf(c.id, 'webhook')).toHaveLength(0);
    // another host is not touched by the ceiling of this one
    expect((await post(`${c.slug}/subscribe`, { type: 'webhook', value: hook(), component_ids: [] })).status).toBe(202);
  });

  it('credentials or another scheme in the URL: 400 at the contract, nothing written', async () => {
    const page = await addPage();
    for (const value of ['https://user:pw@hooks.example.com/x', 'ftp://hooks.example.com/x', 'javascript:alert(1)']) {
      const answer = await post(`${page.slug}/subscribe`, { type: 'webhook', value, component_ids: [] });
      expect(answer.status).toBe(400);
    }
    expect(await rowsOf(page.id, 'webhook')).toHaveLength(0);
  });
});

describe('the cap counts every channel', () => {
  it('confirmed email, telegram and webhook subscribers fill the page: every new request is 409, a pending code is refused as full', async () => {
    const page = await addPage();
    const late = await telegramCode(page.slug);
    // one confirmed of each channel (the email row written directly: its mail flow is the T-274 test)
    await q("INSERT INTO subscribers (org_id, id, page_id, type, value, component_ids, confirmed_at) VALUES ($1, $2, $3, 'email', $4, '{}', now())", [
      company.orgId,
      uuidv7(),
      page.id,
      `cap-${randomUUID().slice(0, 8)}@example.org`,
    ]);
    await start_(`/start ${await telegramCode(page.slug)}`, privateChat(newChat()));
    const url = hook();
    await post(`${page.slug}/subscribe`, { type: 'webhook', value: url, component_ids: [] });
    const id = String((await rowsOf(page.id, 'webhook'))[0]?.['id']);
    const issued = ((await rowsOf(page.id, 'webhook'))[0]?.['confirm_issued_at'] as Date).getTime();
    expect((await post(`${page.slug}/subscriptions/confirm`, { token: webhookConfirmLink(LINK_KEYS, company.orgId, page.id, id, issued).token })).status).toBe(200);
    for (const body of [
      { type: 'telegram', component_ids: [] },
      { type: 'webhook', value: hook(), component_ids: [] },
    ]) {
      const full = await post(`${page.slug}/subscribe`, body);
      expect(full.status, full.text).toBe(409);
      expect(full.body.error?.code).toBe('limit_reached');
    }
    expect((await start_(`/start ${late}`, privateChat(newChat()))).body['text']).toMatch(/больше не принимает/);
    const [held] = await q('SELECT count(*)::int AS n FROM subscribers WHERE org_id = $1 AND page_id = $2 AND confirmed_at IS NOT NULL AND unsubscribed_at IS NULL', [company.orgId, page.id]);
    expect(held?.['n']).toBe(CAP);
  });
});
