// Linking a Telegram account (T-302) against the real database of a slot: POST /me/telegram/link issues a t.me link of the shared bot,
// `/start <code>` on the shared bot's webhook links the sender's Telegram account to the person of the code. Happy path with the ledger
// in account_audit_log, expiry (exactly at it, by the clock of the API), a forged MAC, replay (same and another Telegram account), an
// older link after a newer one, two /start of one code at once, a group chat, a bot sender, a company bot's path, re-linking another
// Telegram account, a Telegram account already linked to somebody else, and the 503 of a server without the shared bot.
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { Global, type INestApplication, Module } from '@nestjs/common';
import { signTelegramLinkCode, telegramWebhookSecret } from '@dozor/crypto/hmac';
import { parseKeyring } from '@dozor/crypto/keyring';
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appDatabase, createPerson, itModule, KEY, type Person } from '../../../test/support.ts';
import { createApi } from '../../app/bootstrap.ts';
import type { ApiDatabase } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import { REALTIME, type Realtime } from '../ws/module.ts';
import { TELEGRAM_LINK_TTL_MS } from './link.ts';
import { telegramModule } from './module.ts';
import { SECRET_HEADER } from './secret.ts';
import type { TelegramWebhookSettings } from './settings.ts';

const SECRET = 'dz_tg_link_integration_0123456789abcdefghij';
const BOT = 'dozor_it_bot';
const KEYRING = parseKeyring(KEY);
const FORGER = parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`);
/** Telegram ids of this file (other files of the slot use 7001..7005). */
let nextTg = 8_100_000 + Math.floor(Math.random() * 100_000) * 10;
const tgId = (): number => (nextTg += 1);

const TEXT = {
  linked: 'Telegram подключён к вашему аккаунту Dozor',
  already: 'Этот Telegram уже подключён к вашему аккаунту Dozor',
  invalid: 'Ссылка недействительна. Получите новую в профиле Dozor',
  expired: 'Ссылка устарела. Получите новую в профиле Dozor',
  used: 'Ссылка уже использована. Получите новую в профиле Dozor',
  superseded: 'Эта ссылка заменена более новой. Откройте последнюю ссылку из профиля Dozor',
} as const;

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
let base: string;
let logs: string[];
/** The clock of the API (whole seconds, so an expiry is exact). */
let nowMs = Math.floor(Date.now() / 1000) * 1000;

async function startApi(settings: TelegramWebhookSettings, lines: string[]): Promise<{ app: INestApplication; base: string }> {
  const started = await createApi({
    database: db,
    keyring: KEYRING,
    clock: () => new Date(nowMs),
    logger: createLogger((_level, line) => lines.push(line)),
    // itModule: the header authenticator (x-test-user) of the account route
    modules: [itModule, { name: 'realtime-spy', module: RealtimeSpy }, telegramModule(() => settings)],
  });
  await started.listen(0, '127.0.0.1');
  return { app: started, base: (await started.getUrl()).replace('[::1]', '127.0.0.1') };
}

async function issue(person: Person | null, at = base): Promise<{ status: number; body: Record<string, unknown>; code: string }> {
  const headers: Record<string, string> = { 'content-type': 'application/json', 'idempotency-key': `it-link-${randomUUID()}` };
  if (person !== null) headers['x-test-user'] = person.userId;
  const response = await fetch(`${at}/api/v1/me/telegram/link`, { method: 'POST', headers });
  const body = (await response.json()) as Record<string, unknown>;
  const url = typeof body['url'] === 'string' ? body['url'] : '';
  return { status: response.status, body, code: new URL(url === '' ? 'https://t.me/x' : url).searchParams.get('start') ?? '' };
}

interface Start {
  readonly from: number;
  readonly chat?: { id: number; type: string };
  readonly isBot?: boolean;
  readonly language?: string;
}

async function start(text: string, who: Start, bot = 'shared', secret = SECRET): Promise<{ status: number; body: Record<string, unknown> }> {
  const message = {
    message_id: 1,
    date: 1,
    from: { id: who.from, is_bot: who.isBot ?? false, first_name: 'Hidden', language_code: who.language ?? 'ru' },
    chat: who.chat ?? { id: who.from, type: 'private' },
    text,
  };
  const response = await fetch(`${base}/api/v1/telegram/webhook/${bot}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [SECRET_HEADER]: secret },
    body: JSON.stringify({ update_id: Math.floor(Math.random() * 1e9), message }),
  });
  const raw = await response.text();
  return { status: response.status, body: raw === '' ? {} : (JSON.parse(raw) as Record<string, unknown>) };
}

const reply = (chatId: number, text: string) => ({ status: 200, body: { method: 'sendMessage', chat_id: chatId, text } });

const contacts = (person: Person) =>
  db.user(person.userId, async ({ query }) =>
    (await query(`SELECT id, value, verified_at FROM user_contacts WHERE user_id = $1 AND type = 'telegram' ORDER BY created_at, id`, [person.userId])).map((row) => ({
      id: String(row['id']),
      value: String(row['value']),
      verified: row['verified_at'] !== null,
    })),
  );

const audit = (person: Person, action: string) =>
  db.user(person.userId, ({ query }) =>
    query('SELECT object_type, object_id, source, diff FROM account_audit_log WHERE user_id = $1 AND action = $2 ORDER BY at, id', [person.userId, action]),
  );

/** A contact written past the API (rows of before T-302, or of another path). */
const plant = (person: Person, value: string, verified = true) =>
  db.user(person.userId, ({ query }) =>
    query(`INSERT INTO user_contacts (user_id, id, type, value, verified_at) VALUES ($1, $2, 'telegram', $3, $4)`, [person.userId, uuidv7(), value, verified ? new Date() : null]),
  );

/** A fresh person with one issued link. */
async function withLink(): Promise<{ person: Person; code: string }> {
  const person = await createPerson(db);
  const issued = await issue(person);
  expect(issued.status).toBe(200);
  return { person, code: issued.code };
}

beforeAll(async () => {
  db = appDatabase();
  logs = [];
  ({ app, base } = await startApi({ sharedBotSecret: SECRET, legacyCallbackKeys: [], botUsername: BOT }, logs));
});

afterAll(async () => {
  await app.close();
  await db.close();
});

describe('POST /api/v1/me/telegram/link', () => {
  it('answers a t.me link of the shared bot with a 60-character code and its expiry; the issue is audited without the code', async () => {
    const person = await createPerson(db);
    const issued = await issue(person);
    expect(issued.status).toBe(200);
    expect(Object.keys(issued.body).sort()).toEqual(['expires_at', 'url']);
    expect(issued.body['url']).toMatch(/^https:\/\/t\.me\/dozor_it_bot\?start=[A-Za-z0-9_-]{60}$/);
    expect(issued.body['expires_at']).toBe(new Date(nowMs + TELEGRAM_LINK_TTL_MS).toISOString());
    const entries = await audit(person, 'me.telegram.link');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ object_type: 'telegram_link', source: 'web' });
    expect(entries[0]?.['object_id']).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(entries)).not.toContain(issued.code);
    expect(logs.join('\n')).not.toContain(issued.code);
    // nothing is linked by issuing
    expect(await contacts(person)).toEqual([]);
  });

  it('without a session is 401 and issues nothing', async () => {
    const anonymous = await issue(null);
    expect(anonymous.status).toBe(401);
    expect(anonymous.body).toMatchObject({ error: { code: 'unauthenticated' } });
  });

  it('a server without the shared bot (no username, or no webhook secret) answers 503 unavailable and audits nothing', async () => {
    for (const settings of [
      { sharedBotSecret: SECRET, legacyCallbackKeys: [], botUsername: null },
      { sharedBotSecret: null, legacyCallbackKeys: [], botUsername: BOT },
    ]) {
      const lines: string[] = [];
      const other = await startApi(settings, lines);
      try {
        const person = await createPerson(db);
        const answer = await issue(person, other.base);
        expect(answer.status).toBe(503);
        expect(answer.body).toMatchObject({ error: { code: 'unavailable' } });
        expect(await audit(person, 'me.telegram.link')).toHaveLength(0);
      } finally {
        await other.app.close();
      }
    }
  });
});

describe('/start <code> on the shared bot', () => {
  it('links the Telegram account of the private chat to the person of the code: one verified contact, the use audited (source telegram)', async () => {
    const { person, code } = await withLink();
    const tg = tgId();
    expect(await start(`/start ${code}`, { from: tg })).toEqual(reply(tg, TEXT.linked));
    const rows = await contacts(person);
    expect(rows).toEqual([{ id: expect.any(String) as unknown, value: String(tg), verified: true }]);
    const [issued] = await audit(person, 'me.telegram.link');
    const used = await audit(person, 'telegram.link');
    expect(used).toHaveLength(1);
    expect(used[0]).toMatchObject({ object_type: 'telegram_link', object_id: issued?.['object_id'], source: 'telegram', diff: { after: { contact_id: rows[0]?.id, outcome: 'added' } } });
    // neither the Telegram id nor the code is audited or logged
    expect(JSON.stringify(used)).not.toContain(String(tg));
    expect(JSON.stringify(used)).not.toContain(code);
    expect(logs.join('\n')).not.toContain(code);
    // English Telegram, English answer (a new link of the same account: already linked)
    const again = await issue(person);
    expect(await start(`/start ${again.code}`, { from: tg, language: 'en' })).toEqual(reply(tg, 'This Telegram is already connected to your Dozor account'));
  });

  it('replay: a used code links nothing again, neither the same Telegram account nor another one', async () => {
    const { person, code } = await withLink();
    const tg = tgId();
    const stranger = tgId();
    expect((await start(`/start ${code}`, { from: tg })).body).toMatchObject({ text: TEXT.linked });
    const before = await contacts(person);
    // the same Telegram account (a second press, a redelivered update): told it is linked, nothing written
    expect(await start(`/start ${code}`, { from: tg })).toEqual(reply(tg, TEXT.already));
    // a forwarded link opened by somebody else after the use: refused
    expect(await start(`/start ${code}`, { from: stranger })).toEqual(reply(stranger, TEXT.used));
    expect(await contacts(person)).toEqual(before);
    expect(await audit(person, 'telegram.link')).toHaveLength(1);
  });

  it('expired: by the clock of the API, valid 1 s before the expiry, refused exactly at it; nothing written', async () => {
    const { person, code } = await withLink();
    const issuedAt = nowMs;
    const tg = tgId();
    try {
      nowMs = issuedAt + TELEGRAM_LINK_TTL_MS;
      expect(await start(`/start ${code}`, { from: tg })).toEqual(reply(tg, TEXT.expired));
      nowMs = issuedAt + 365 * 24 * 60 * 60_000;
      expect(await start(`/start ${code}`, { from: tg })).toEqual(reply(tg, TEXT.expired));
      expect(await contacts(person)).toEqual([]);
      expect(await audit(person, 'telegram.link')).toHaveLength(0);
      nowMs = issuedAt + TELEGRAM_LINK_TTL_MS - 1000;
      expect(await start(`/start ${code}`, { from: tg })).toEqual(reply(tg, TEXT.linked));
    } finally {
      nowMs = issuedAt;
    }
  });

  it('a forged or altered code is invalid and changes nothing (another keyring, another person, a changed character)', async () => {
    const { person, code } = await withLink();
    const tg = tgId();
    const forged = signTelegramLinkCode(FORGER, { userId: person.userId, nowMs, ttlMs: TELEGRAM_LINK_TTL_MS }).code.expose();
    const altered = `${code.slice(0, 30)}${code[30] === 'A' ? 'B' : 'A'}${code.slice(31)}`;
    for (const text of [`/start ${forged}`, `/start ${altered}`, '/start x', `/start ${code.slice(0, 59)}`]) {
      expect(await start(text, { from: tg }), text.slice(0, 20)).toEqual(reply(tg, TEXT.invalid));
    }
    expect(await contacts(person)).toEqual([]);
    expect(await audit(person, 'telegram.link')).toHaveLength(0);
    // the real code still works afterwards
    expect((await start(`/start ${code}`, { from: tg })).body).toMatchObject({ text: TEXT.linked });
  });

  it('only the newest link of a person works: an older one is refused as superseded, the newer one links', async () => {
    const { person, code: older } = await withLink();
    const newer = (await issue(person)).code;
    const tg = tgId();
    expect(await start(`/start ${older}`, { from: tg })).toEqual(reply(tg, TEXT.superseded));
    expect(await contacts(person)).toEqual([]);
    expect((await start(`/start ${newer}`, { from: tg })).body).toMatchObject({ text: TEXT.linked });
    // and after the use of the newer one the older one is still nothing
    expect((await start(`/start ${older}`, { from: tgId() })).body).toMatchObject({ text: TEXT.superseded });
    expect(await audit(person, 'telegram.link')).toHaveLength(1);
  });

  it('two /start of one code at once (two Telegram accounts): exactly one links, the other is told the code is used', async () => {
    const { person, code } = await withLink();
    const [one, two] = [tgId(), tgId()];
    const answers = await Promise.all([start(`/start ${code}`, { from: one }), start(`/start ${code}`, { from: two })]);
    expect(answers.map((answer) => answer.body['text']).sort()).toEqual([TEXT.linked, TEXT.used].sort());
    const rows = await contacts(person);
    expect(rows).toHaveLength(1);
    const winner = answers.find((answer) => answer.body['text'] === TEXT.linked)?.body['chat_id'];
    expect(rows[0]?.value).toBe(String(winner));
    expect(await audit(person, 'telegram.link')).toHaveLength(1);
  });

  it('a group chat, a bot sender, a chat that is not the sender, a bare /start: no answer at all, and the code is not used up', async () => {
    const { person, code } = await withLink();
    const tg = tgId();
    for (const who of [
      { from: tg, chat: { id: -100_500, type: 'group' } },
      { from: tg, chat: { id: -100_501, type: 'supergroup' } },
      // not a private chat even when the ids agree (each check stands on its own)
      { from: tg, chat: { id: tg, type: 'group' } },
      { from: tg, chat: { id: tg + 1, type: 'private' } },
      { from: tg, isBot: true },
    ] satisfies Start[]) {
      expect(await start(`/start ${code}`, who), JSON.stringify(who)).toEqual({ status: 200, body: {} });
    }
    expect(await start('/start', { from: tg })).toEqual({ status: 200, body: {} });
    expect(await start('hello', { from: tg })).toEqual({ status: 200, body: {} });
    expect(await contacts(person)).toEqual([]);
    expect(await audit(person, 'telegram.link')).toHaveLength(0);
    expect((await start(`/start ${code}`, { from: tg })).body).toMatchObject({ text: TEXT.linked });
  });

  // T-302 review r1: an update Telegram would send again and again if it were refused (it holds up the presses of that bot behind it)
  it('a message out of bounds or malformed is answered 200 with nothing, on the shared and a company bot path, and links nothing', async () => {
    const { person, code } = await withLink();
    const tg = tgId();
    const channelId = uuidv7();
    const good = { message_id: 1, from: { id: tg, is_bot: false, language_code: 'ru' }, chat: { id: tg, type: 'private' }, text: `/start ${code}` };
    const post = async (message: unknown, bot: string, secret: string): Promise<{ status: number; body: unknown }> => {
      const response = await fetch(`${base}/api/v1/telegram/webhook/${bot}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [SECRET_HEADER]: secret },
        body: JSON.stringify({ update_id: Math.floor(Math.random() * 1e9), message }),
      });
      return { status: response.status, body: await response.json() };
    };
    for (const message of [
      { ...good, text: `/start ${code} ${'😀'.repeat(3000)}` },
      { ...good, from: { ...good.from, language_code: 'x'.repeat(36) } },
      { ...good, chat: { id: tg, type: 'x'.repeat(21) } },
      { ...good, text: 42 },
      { text: good.text },
      'hello',
    ]) {
      expect(await post(message, 'shared', SECRET), JSON.stringify(message).slice(0, 60)).toEqual({ status: 200, body: {} });
      expect(await post(message, channelId, telegramWebhookSecret(KEYRING, channelId).expose())).toEqual({ status: 200, body: {} });
    }
    expect(await contacts(person)).toEqual([]);
    expect(await audit(person, 'telegram.link')).toHaveLength(0);
    // the code was not used up by any of them
    expect((await start(`/start ${code}`, { from: tg })).body).toMatchObject({ text: TEXT.linked });
  });

  it("a company bot's path takes no link (its bot never writes to persons): no answer, the code is not used up", async () => {
    const { person, code } = await withLink();
    const channelId = uuidv7();
    const tg = tgId();
    expect(await start(`/start ${code}`, { from: tg }, channelId, telegramWebhookSecret(KEYRING, channelId).expose())).toEqual({ status: 200, body: {} });
    // and the shared bot's path still needs its own secret
    expect((await start(`/start ${code}`, { from: tg }, 'shared', `${SECRET}x`)).status).toBe(401);
    expect(await contacts(person)).toEqual([]);
    expect((await start(`/start ${code}`, { from: tg })).body).toMatchObject({ text: TEXT.linked });
  });

  it('linking another Telegram account replaces the old one (one telegram contact per person); extra rows of before go', async () => {
    const person = await createPerson(db);
    const [old, extra, fresh] = [tgId(), tgId(), tgId()];
    await plant(person, String(old));
    await plant(person, String(extra), false);
    const [kept] = await contacts(person);
    const { code } = await issue(person);
    expect((await start(`/start ${code}`, { from: fresh })).body).toMatchObject({ text: TEXT.linked });
    // the oldest row now names the new account (deliveries queued for the person follow it), the other row is gone
    expect(await contacts(person)).toEqual([{ id: kept?.id, value: String(fresh), verified: true }]);
    expect((await audit(person, 'telegram.link'))[0]).toMatchObject({ diff: { after: { contact_id: kept?.id, outcome: 'replaced', removed_contacts: 1 } } });
  });

  it('a Telegram account already linked to another person: linked to this one too, the other person is not read or changed', async () => {
    const tg = tgId();
    const { person: first, code: firstCode } = await withLink();
    expect((await start(`/start ${firstCode}`, { from: tg })).body).toMatchObject({ text: TEXT.linked });
    const firstRows = await contacts(first);
    const { person: second, code } = await withLink();
    expect(await start(`/start ${code}`, { from: tg })).toEqual(reply(tg, TEXT.linked));
    expect(await contacts(second)).toEqual([{ id: expect.any(String) as unknown, value: String(tg), verified: true }]);
    expect(await contacts(first)).toEqual(firstRows);
    expect(await audit(first, 'telegram.link')).toHaveLength(1);
  });

  it('a code of an account that does not exist (deleted after the issue) is invalid and writes nothing', async () => {
    const nobody = uuidv7();
    const code = signTelegramLinkCode(KEYRING, { userId: nobody, nowMs, ttlMs: TELEGRAM_LINK_TTL_MS }).code.expose();
    const tg = tgId();
    expect(await start(`/start ${code}`, { from: tg })).toEqual(reply(tg, TEXT.invalid));
    expect(await db.user(nobody, ({ query }) => query('SELECT 1 FROM user_contacts WHERE user_id = $1', [nobody]))).toEqual([]);
  });
});
