// Linking a Telegram account (T-302) against the real database of a slot: POST /me/telegram/link issues a t.me link of the shared bot,
// `/start <code>` on the shared bot's webhook links the sender's Telegram account to the person of the code. Happy path with the ledger
// in account_audit_log, expiry (exactly at it, by the clock of the API), a forged MAC, replay (same and another Telegram account), an
// older link after a newer one, two /start of one code at once, a group chat, a bot sender, a company bot's path, re-linking another
// Telegram account, the 503 of a server without the shared bot, and T-371: a Telegram account linked to somebody else moves to the
// account that linked it last (claim of migration 0004-18), the answer names the account by its masked e-mail; T-425: the account that
// loses it gets a letter through the outbox (policy claim_moved_mail of migration 0004-22).
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { Global, type INestApplication, Module } from '@nestjs/common';
import { signTelegramLinkCode, telegramWebhookSecret } from '@dozor/crypto/hmac';
import { parseKeyring } from '@dozor/crypto/keyring';
import { DbError, uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DATABASE_PACKAGE, url } from '../../../test/slots.ts';
import { appDatabase, type Company, createCompany, createPerson, itModule, KEY, type Person } from '../../../test/support.ts';
import { createApi } from '../../app/bootstrap.ts';
import type { ApiDatabase } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import { REALTIME, type Realtime } from '../ws/module.ts';
import { TELEGRAM_LINK_TTL_MS, TELEGRAM_MOVED_KIND } from './link.ts';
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

/** The account as the answers name it (T-371): createPerson makes `<8 hex>@example.invalid`, masked `<first>***@e***.invalid`. */
const masked = (person: Person): string => {
  expect(person.email).toMatch(/^[0-9a-f]{8}@example\.invalid$/);
  return `${person.email.slice(0, 1)}***@e***.invalid`;
};
const LINKED = (person: Person): string => `Telegram подключён к аккаунту Dozor ${masked(person)}`;
const ALREADY = (person: Person): string => `Этот Telegram уже подключён к аккаунту Dozor ${masked(person)}`;
const TEXT = {
  invalid: 'Ссылка недействительна. Получите новую в профиле Dozor',
  expired: 'Ссылка устарела. Получите новую в профиле Dozor',
  used: 'Ссылка уже использована. Получите новую в профиле Dozor',
  superseded: 'Эта ссылка заменена более новой. Откройте последнюю ссылку из профиля Dozor',
  needsCompany: 'Этот Telegram уже привязан к другому аккаунту Dozor. Чтобы перенести его, сначала создайте компанию или вступите в неё',
} as const;
const TEXT_EN_NEEDS_COMPANY = 'This Telegram is already linked to another Dozor account. To move it, first create or join a company';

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

/** The contacts of the person that are not Telegram ones. */
const otherContacts = (person: Person) =>
  db.user(person.userId, async ({ query }) =>
    (await query(`SELECT type, value FROM user_contacts WHERE user_id = $1 AND type <> 'telegram' ORDER BY created_at, id`, [person.userId])).map((row) => ({
      type: String(row['type']),
      value: String(row['value']),
    })),
  );

/** The Telegram claims of the person (migration 0004-18): none outside a /start. */
const claimsOf = (person: Person) => db.user(person.userId, ({ query }) => query('SELECT telegram_id FROM telegram_claims WHERE user_id = $1', [person.userId]));

type ScopeQuery = (sql: string, values?: readonly unknown[]) => Promise<Record<string, unknown>[]>;

/**
 * A transaction of `person` held open: `setup` runs, `ready` resolves, and the transaction stays open (its locks held) until `end`, which
 * runs `teardown` and commits. Stands in for another /start between its claim and its commit.
 */
function holdOpen(person: Person, setup: (query: ScopeQuery) => Promise<unknown>, teardown: (query: ScopeQuery) => Promise<unknown>) {
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let opened = (): void => undefined;
  const isOpen = new Promise<void>((resolve) => {
    opened = resolve;
  });
  const done = db.user(person.userId, async ({ query }) => {
    await setup(query);
    opened();
    await gate;
    await teardown(query);
  });
  const closedEarly = done.then(() => Promise.reject(new Error('the held transaction ended before it was held')));
  return {
    ready: Promise.race([isOpen, closedEarly]),
    end: async (): Promise<void> => {
      release();
      await done;
    },
  };
}

interface PgClient {
  connect(): Promise<void>;
  query(sql: string): Promise<{ rows: { n: number }[] }>;
  end(): Promise<void>;
}

/**
 * Waits until `count` statements wait for a lock while inserting a Telegram claim, and returns that count. The sql guard of the database
 * client refuses pg_* relations, so a plain connection of the same role (pg of the database package; the app role sees the statements
 * and wait events of its own backends) polls pg_stat_activity. Red after 15 s.
 */
async function claimWaits(count: number): Promise<number> {
  const { Client } = createRequire(`${DATABASE_PACKAGE}package.json`)('pg') as { Client: new (options: { connectionString: string }) => PgClient };
  const client = new Client({ connectionString: url('dozor_app') });
  await client.connect();
  try {
    const until = Date.now() + 15_000;
    for (;;) {
      const { rows } = await client.query(
        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%INSERT INTO telegram_claims%'",
      );
      const n = rows[0]?.n ?? 0;
      if (n >= count) return n;
      if (Date.now() > until) throw new Error(`${n} of ${count} /start waited for a Telegram claim`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  } finally {
    await client.end();
  }
}

const audit = (person: Person, action: string) =>
  db.user(person.userId, ({ query }) =>
    query('SELECT object_type, object_id, source, diff FROM account_audit_log WHERE user_id = $1 AND action = $2 ORDER BY at, id', [person.userId, action]),
  );

/** A contact written past the API (rows of before T-302, or of another path). */
const plant = (person: Person, value: string, verified = true) =>
  db.user(person.userId, ({ query }) =>
    query(`INSERT INTO user_contacts (user_id, id, type, value, verified_at) VALUES ($1, $2, 'telegram', $3, $4)`, [person.userId, uuidv7(), value, verified ? new Date() : null]),
  );

/**
 * A fresh person with one issued link and, unless `company` is false, one company (T-425: a person without a company does not take a
 * Telegram id another account holds).
 */
async function withLink(): Promise<{ person: Person; code: string; company: Company }>;
async function withLink(company: false): Promise<{ person: Person; code: string; company: null }>;
async function withLink(company = true): Promise<{ person: Person; code: string; company: Company | null }> {
  const person = await createPerson(db);
  const own = company ? await createCompany(db, person) : null;
  const issued = await issue(person);
  expect(issued.status).toBe(200);
  return { person, code: issued.code, company: own };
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
    expect(await start(`/start ${code}`, { from: tg })).toEqual(reply(tg, LINKED(person)));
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
    expect(await start(`/start ${again.code}`, { from: tg, language: 'en' })).toEqual(reply(tg, `This Telegram is already connected to the Dozor account ${masked(person)}`));
  });

  it('replay: a used code links nothing again, neither the same Telegram account nor another one', async () => {
    const { person, code } = await withLink();
    const tg = tgId();
    const stranger = tgId();
    expect((await start(`/start ${code}`, { from: tg })).body).toMatchObject({ text: LINKED(person) });
    const before = await contacts(person);
    // the same Telegram account (a second press, a redelivered update): told it is linked, nothing written
    expect(await start(`/start ${code}`, { from: tg })).toEqual(reply(tg, ALREADY(person)));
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
      expect(await start(`/start ${code}`, { from: tg })).toEqual(reply(tg, LINKED(person)));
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
    expect((await start(`/start ${code}`, { from: tg })).body).toMatchObject({ text: LINKED(person) });
  });

  it('only the newest link of a person works: an older one is refused as superseded, the newer one links', async () => {
    const { person, code: older } = await withLink();
    const newer = (await issue(person)).code;
    const tg = tgId();
    expect(await start(`/start ${older}`, { from: tg })).toEqual(reply(tg, TEXT.superseded));
    expect(await contacts(person)).toEqual([]);
    expect((await start(`/start ${newer}`, { from: tg })).body).toMatchObject({ text: LINKED(person) });
    // and after the use of the newer one the older one is still nothing
    expect((await start(`/start ${older}`, { from: tgId() })).body).toMatchObject({ text: TEXT.superseded });
    expect(await audit(person, 'telegram.link')).toHaveLength(1);
  });

  it('two /start of one code at once (two Telegram accounts): exactly one links, the other is told the code is used', async () => {
    const { person, code } = await withLink();
    const [one, two] = [tgId(), tgId()];
    const answers = await Promise.all([start(`/start ${code}`, { from: one }), start(`/start ${code}`, { from: two })]);
    expect(answers.map((answer) => answer.body['text']).sort()).toEqual([LINKED(person), TEXT.used].sort());
    const rows = await contacts(person);
    expect(rows).toHaveLength(1);
    const winner = answers.find((answer) => answer.body['text'] === LINKED(person))?.body['chat_id'];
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
    expect((await start(`/start ${code}`, { from: tg })).body).toMatchObject({ text: LINKED(person) });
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
    expect((await start(`/start ${code}`, { from: tg })).body).toMatchObject({ text: LINKED(person) });
  });

  it("a company bot's path takes no link (its bot never writes to persons): no answer, the code is not used up", async () => {
    const { person, code } = await withLink();
    const channelId = uuidv7();
    const tg = tgId();
    expect(await start(`/start ${code}`, { from: tg }, channelId, telegramWebhookSecret(KEYRING, channelId).expose())).toEqual({ status: 200, body: {} });
    // and the shared bot's path still needs its own secret
    expect((await start(`/start ${code}`, { from: tg }, 'shared', `${SECRET}x`)).status).toBe(401);
    expect(await contacts(person)).toEqual([]);
    expect((await start(`/start ${code}`, { from: tg })).body).toMatchObject({ text: LINKED(person) });
  });

  it('linking another Telegram account replaces the old one (one telegram contact per person); extra rows of before go', async () => {
    const person = await createPerson(db);
    const [old, extra, fresh] = [tgId(), tgId(), tgId()];
    await plant(person, String(old));
    await plant(person, String(extra), false);
    const [kept] = await contacts(person);
    const { code } = await issue(person);
    expect((await start(`/start ${code}`, { from: fresh })).body).toMatchObject({ text: LINKED(person) });
    // the oldest row now names the new account (deliveries queued for the person follow it), the other row is gone
    expect(await contacts(person)).toEqual([{ id: kept?.id, value: String(fresh), verified: true }]);
    expect((await audit(person, 'telegram.link'))[0]).toMatchObject({ diff: { after: { contact_id: kept?.id, outcome: 'replaced', removed_contacts: 1 } } });
  });

  it('a code of an account that does not exist (deleted after the issue) is invalid and writes nothing', async () => {
    const nobody = uuidv7();
    const code = signTelegramLinkCode(KEYRING, { userId: nobody, nowMs, ttlMs: TELEGRAM_LINK_TTL_MS }).code.expose();
    const tg = tgId();
    expect(await start(`/start ${code}`, { from: tg })).toEqual(reply(tg, TEXT.invalid));
    expect(await db.user(nobody, ({ query }) => query('SELECT 1 FROM user_contacts WHERE user_id = $1', [nobody]))).toEqual([]);
  });
});

describe('the last account owns a Telegram id (T-371)', () => {
  it('a Telegram account linked to another person moves to this one in the same transaction; the answer names this account', async () => {
    const tg = tgId();
    const { person: first, code: firstCode } = await withLink();
    expect(await start(`/start ${firstCode}`, { from: tg })).toEqual(reply(tg, LINKED(first)));
    // the other person keeps every other contact (an e-mail, another Telegram id is impossible: one per person; a value equal to the id
    // in another channel is not a Telegram contact)
    await db.user(first.userId, ({ query }) =>
      query(`INSERT INTO user_contacts (user_id, id, type, value, verified_at) VALUES ($1, $2, 'email', $3, now())`, [first.userId, uuidv7(), String(tg)]),
    );
    const { person: second, code } = await withLink();
    expect(await start(`/start ${code}`, { from: tg })).toEqual(reply(tg, LINKED(second)));
    expect(await contacts(second)).toEqual([{ id: expect.any(String) as unknown, value: String(tg), verified: true }]);
    expect(await contacts(first)).toEqual([]);
    expect(await otherContacts(first)).toEqual([{ type: 'email', value: String(tg) }]);
    // audited by the caller as a count only: never the id, never the other account
    const [used] = await audit(second, 'telegram.link');
    expect(used).toMatchObject({ source: 'telegram', diff: { after: { outcome: 'added', moved_from_accounts: 1 } } });
    expect(JSON.stringify(used)).not.toContain(first.userId);
    expect(JSON.stringify(used)).not.toContain(String(tg));
    // the audit of the other person is not written (its scope is not the caller's)
    expect(await audit(first, 'telegram.link')).toHaveLength(1);
    expect(await claimsOf(first)).toEqual([]);
    expect(await claimsOf(second)).toEqual([]);
  });

  it('and back: the first person links it again with a new link and owns it again', async () => {
    const tg = tgId();
    const { person: first, code: one } = await withLink();
    expect((await start(`/start ${one}`, { from: tg })).body).toMatchObject({ text: LINKED(first) });
    const { person: second, code: two } = await withLink();
    expect((await start(`/start ${two}`, { from: tg })).body).toMatchObject({ text: LINKED(second) });
    const again = await issue(first);
    expect(await start(`/start ${again.code}`, { from: tg })).toEqual(reply(tg, LINKED(first)));
    expect((await contacts(first)).map((row) => row.value)).toEqual([String(tg)]);
    expect(await contacts(second)).toEqual([]);
    // a replay of the second person's used code does not take it back: the second person no longer holds that Telegram account
    expect(await start(`/start ${two}`, { from: tg })).toEqual(reply(tg, TEXT.used));
    expect((await contacts(first)).map((row) => row.value)).toEqual([String(tg)]);
  });

  it('a Telegram id held by the caller and by others (rows of before T-371): the others lose it, the caller is told it is already linked', async () => {
    const tg = tgId();
    const [a, b] = [await createPerson(db), await createPerson(db)];
    await plant(a, String(tg));
    await plant(b, String(tg));
    const { person: caller, code } = await withLink();
    await plant(caller, String(tg));
    expect(await start(`/start ${code}`, { from: tg })).toEqual(reply(tg, ALREADY(caller)));
    expect(await contacts(a)).toEqual([]);
    expect(await contacts(b)).toEqual([]);
    expect((await contacts(caller)).map((row) => row.value)).toEqual([String(tg)]);
    expect((await audit(caller, 'telegram.link'))[0]).toMatchObject({ diff: { after: { outcome: 'refreshed', moved_from_accounts: 2 } } });
  });

  it('only exactly that id moves: another Telegram id of another person is not touched', async () => {
    const [tg, other] = [tgId(), tgId()];
    const bystander = await createPerson(db);
    await plant(bystander, String(other));
    const { person, code } = await withLink();
    expect((await start(`/start ${code}`, { from: tg })).body).toMatchObject({ text: LINKED(person) });
    expect((await contacts(bystander)).map((row) => row.value)).toEqual([String(other)]);
    // no moved_from_accounts when nobody else held it
    const [used] = await audit(person, 'telegram.link');
    expect(used?.['diff']).toEqual({ after: { contact_id: expect.any(String) as unknown, outcome: 'added' } });
  });

  it('a refused /start (used, superseded, expired, invalid) moves nothing', async () => {
    const tg = tgId();
    const { person: owner, code: ownerCode } = await withLink();
    expect((await start(`/start ${ownerCode}`, { from: tg })).body).toMatchObject({ text: LINKED(owner) });
    const { person: other, code: older } = await withLink();
    const newer = (await issue(other)).code;
    expect(await start(`/start ${older}`, { from: tg })).toEqual(reply(tg, TEXT.superseded));
    const issuedAt = nowMs;
    try {
      nowMs = issuedAt + TELEGRAM_LINK_TTL_MS;
      expect(await start(`/start ${newer}`, { from: tg })).toEqual(reply(tg, TEXT.expired));
    } finally {
      nowMs = issuedAt;
    }
    expect(await start(`/start ${newer.slice(0, 59)}x`, { from: tg })).toEqual(reply(tg, TEXT.invalid));
    // the newer code used by another Telegram account, then replayed by this one: used, nothing moves
    expect((await start(`/start ${newer}`, { from: tgId() })).body).toMatchObject({ text: LINKED(other) });
    expect(await start(`/start ${newer}`, { from: tg })).toEqual(reply(tg, TEXT.used));
    expect((await contacts(owner)).map((row) => row.value)).toEqual([String(tg)]);
  });

  it('another account linking the same Telegram account at the same time: this /start waits for its claim, then takes the id (the later wins)', async () => {
    const tg = tgId();
    const other = await createPerson(db);
    const { person, code } = await withLink();
    // the other account's /start, held open between its claim and its commit (it links tg to itself, as linkTelegram would)
    const holder = holdOpen(other, async (query) => {
      await query('INSERT INTO telegram_claims (user_id, telegram_id) VALUES ($1, $2)', [other.userId, String(tg)]);
      await query(`INSERT INTO user_contacts (user_id, id, type, value, verified_at) VALUES ($1, $2, 'telegram', $3, now())`, [other.userId, uuidv7(), String(tg)]);
    }, (query) => query('DELETE FROM telegram_claims WHERE user_id = $1', [other.userId]));
    await holder.ready;
    let answered = false;
    const answer = start(`/start ${code}`, { from: tg }).finally(() => {
      answered = true;
    });
    try {
      expect(await claimWaits(1)).toBe(1);
      expect(answered).toBe(false);
    } finally {
      await holder.end();
    }
    expect(await answer).toEqual(reply(tg, LINKED(person)));
    expect((await contacts(person)).map((row) => row.value)).toEqual([String(tg)]);
    expect(await contacts(other)).toEqual([]);
    expect((await audit(person, 'telegram.link'))[0]).toMatchObject({ diff: { after: { moved_from_accounts: 1 } } });
    expect(await claimsOf(person)).toEqual([]);
    expect(await claimsOf(other)).toEqual([]);
  });

  it('a crossed swap (A holds T1, B holds T2; T2 opens the link of A, T1 the link of B): both claim T1 first, no deadlock, the ids swap', async () => {
    // consecutive ids of one length: t1 is also the smaller text, the order the claims are taken in
    const t1 = tgId();
    const t2 = tgId();
    expect(String(t1) < String(t2)).toBe(true);
    const a = await withLink();
    const b = await withLink();
    await plant(a.person, String(t1));
    await plant(b.person, String(t2));
    // a third account holds the claim of T1 open, so that both /start are seen waiting at their FIRST claim (T1, the smaller id): with
    // only the new id claimed, the /start of T2 (A's link) would claim T2 alone and never wait here
    const blocker = await createPerson(db);
    const holder = holdOpen(blocker, (query) => query('INSERT INTO telegram_claims (user_id, telegram_id) VALUES ($1, $2)', [blocker.userId, String(t1)]), (query) =>
      query('DELETE FROM telegram_claims WHERE user_id = $1', [blocker.userId]),
    );
    await holder.ready;
    const answers = Promise.all([start(`/start ${a.code}`, { from: t2 }), start(`/start ${b.code}`, { from: t1 })]);
    try {
      expect(await claimWaits(2)).toBe(2);
      expect(await contacts(a.person)).toHaveLength(1);
      expect(await contacts(b.person)).toHaveLength(1);
    } finally {
      await holder.end();
    }
    expect(await answers).toEqual([reply(t2, LINKED(a.person)), reply(t1, LINKED(b.person))]);
    expect((await contacts(a.person)).map((row) => row.value)).toEqual([String(t2)]);
    expect((await contacts(b.person)).map((row) => row.value)).toEqual([String(t1)]);
    for (const person of [a.person, b.person, blocker]) expect(await claimsOf(person)).toEqual([]);
  });

  it('a claim of the id that somebody else holds (it never outlives a transaction): fails closed, nothing is linked or moved', async () => {
    const tg = tgId();
    const { person: holder, code: holderCode } = await withLink();
    expect((await start(`/start ${holderCode}`, { from: tg })).body).toMatchObject({ text: LINKED(holder) });
    const stale = await createPerson(db);
    await db.user(stale.userId, ({ query }) => query('INSERT INTO telegram_claims (user_id, telegram_id) VALUES ($1, $2)', [stale.userId, String(tg)]));
    try {
      const { person, code } = await withLink();
      const answer = await start(`/start ${code}`, { from: tg });
      expect(answer.status).toBe(500);
      expect(JSON.stringify(answer.body)).not.toContain(String(tg));
      expect(await contacts(person)).toEqual([]);
      expect(await audit(person, 'telegram.link')).toHaveLength(0);
      expect((await contacts(holder)).map((row) => row.value)).toEqual([String(tg)]);
      // the code was not used up: once the claim is gone it links
      await db.user(stale.userId, ({ query }) => query('DELETE FROM telegram_claims WHERE user_id = $1', [stale.userId]));
      expect(await start(`/start ${code}`, { from: tg })).toEqual(reply(tg, LINKED(person)));
      expect(await contacts(holder)).toEqual([]);
    } finally {
      await db.user(stale.userId, ({ query }) => query('DELETE FROM telegram_claims WHERE user_id = $1', [stale.userId]));
    }
    expect(logs.join('\n')).not.toContain(String(tg));
  });
});

/** The telegram_moved_email rows of a company, oldest first. */
const letters = (company: Company) =>
  db.tenant(company.orgId, ({ query }) => query('SELECT kind, status, payload FROM outbox WHERE kind = $1 ORDER BY id', [TELEGRAM_MOVED_KIND]));

const letterTo = (person: Person) => ({ kind: TELEGRAM_MOVED_KIND, status: 'pending', payload: { v: 1, userId: person.userId, locale: 'ru' } });

/** The SQLSTATE a statement fails with, null when it runs. */
async function stateOf(run: () => Promise<unknown>): Promise<string | null> {
  try {
    await run();
    return null;
  } catch (error) {
    if (error instanceof DbError) return error.sqlState;
    throw error;
  }
}

class RolledBack extends Error {}

describe('the account that loses its Telegram gets a letter (T-425)', () => {
  it('one telegram_moved_email row under the oldest company of the linking account, in the link transaction; ids and language only', async () => {
    const tg = tgId();
    // the company of the account that loses the Telegram: the letter does not go there
    const { person: first, code: firstCode, company: firstCompany } = await withLink();
    expect((await start(`/start ${firstCode}`, { from: tg })).body).toMatchObject({ text: LINKED(first) });
    const { person: second, code } = await withLink(false);
    const older = await createCompany(db, second);
    const newer = await createCompany(db, second);
    expect(await start(`/start ${code}`, { from: tg })).toEqual(reply(tg, LINKED(second)));
    expect(await contacts(first)).toEqual([]);
    const rows = await letters(older);
    expect(rows).toEqual([letterTo(first)]);
    expect(await letters(newer)).toEqual([]);
    expect(await letters(firstCompany)).toEqual([]);
    // no Telegram id, no address, no account that took it: neither in the row nor in the logs
    for (const hidden of [String(tg), second.userId, second.email, first.email]) {
      expect(JSON.stringify(rows), hidden).not.toContain(hidden);
    }
    expect(logs.join('\n')).not.toContain(String(tg));
    expect(await claimsOf(second)).toEqual([]);
  });

  it('an account without a company does not take a Telegram another account holds (fail closed); the link stays unused', async () => {
    const tg = tgId();
    const { person: first, code: firstCode, company: firstCompany } = await withLink();
    expect((await start(`/start ${firstCode}`, { from: tg })).body).toMatchObject({ text: LINKED(first) });
    const [before] = await contacts(first);
    const { person: second, code } = await withLink(false);
    expect(await start(`/start ${code}`, { from: tg })).toEqual(reply(tg, TEXT.needsCompany));
    expect(await start(`/start ${code}`, { from: tg, language: 'en' })).toEqual(reply(tg, TEXT_EN_NEEDS_COMPANY));
    // no takeover: the previous owner keeps the very same contact, nothing is written for the caller, no claim stays, no letter
    expect(await contacts(first)).toEqual([before]);
    expect(await contacts(second)).toEqual([]);
    expect(await audit(second, 'telegram.link')).toHaveLength(0);
    expect(await claimsOf(second)).toEqual([]);
    expect(await letters(firstCompany)).toEqual([]);
    expect(logs.join('\n')).not.toContain(String(tg));
    // the link was not used up: with a company it moves the Telegram, and the letter is written under that company
    const company = await createCompany(db, second);
    expect(await start(`/start ${code}`, { from: tg })).toEqual(reply(tg, LINKED(second)));
    expect(await contacts(first)).toEqual([]);
    expect(await letters(company)).toEqual([letterTo(first)]);
  });

  it('a Telegram nobody else holds links to an account without a company as before', async () => {
    const tg = tgId();
    const { person, code } = await withLink(false);
    expect(await start(`/start ${code}`, { from: tg })).toEqual(reply(tg, LINKED(person)));
    expect((await contacts(person)).map((row) => row.value)).toEqual([String(tg)]);
  });

  it('two accounts link the same Telegram at once: both link one after the other, and each account that lost it gets one letter', async () => {
    const tg = tgId();
    const { person: holder, code: holderCode, company: holderCompany } = await withLink();
    expect((await start(`/start ${holderCode}`, { from: tg })).body).toMatchObject({ text: LINKED(holder) });
    const [a, b] = [await withLink(), await withLink()];
    const answers = await Promise.all([start(`/start ${a.code}`, { from: tg }), start(`/start ${b.code}`, { from: tg })]);
    expect(answers).toEqual([reply(tg, LINKED(a.person)), reply(tg, LINKED(b.person))]);
    // the later one owns it; the earlier one took it from the holder and lost it to the later one
    const [last, earlier] = (await contacts(a.person)).length === 1 ? [a, b] : [b, a];
    expect((await contacts(last.person)).map((row) => row.value)).toEqual([String(tg)]);
    expect(await contacts(earlier.person)).toEqual([]);
    expect(await contacts(holder)).toEqual([]);
    expect(await letters(earlier.company)).toEqual([letterTo(holder)]);
    expect(await letters(last.company)).toEqual([letterTo(earlier.person)]);
    expect(await letters(holderCompany)).toEqual([]);
  });

  it('every other account that held the id gets one letter, the caller none; no other id is mailed', async () => {
    const tg = tgId();
    const [a, b, bystander] = [await createPerson(db), await createPerson(db), await createPerson(db)];
    await plant(a, String(tg));
    await plant(b, String(tg), false);
    await plant(bystander, String(tgId()));
    const { person: caller, code, company } = await withLink();
    await plant(caller, String(tg));
    expect(await start(`/start ${code}`, { from: tg })).toEqual(reply(tg, ALREADY(caller)));
    const rows = await letters(company);
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(expect.arrayContaining([letterTo(a), letterTo(b)]));
    expect(JSON.stringify(rows)).not.toContain(caller.userId);
    expect(JSON.stringify(rows)).not.toContain(bystander.userId);
  });

  it('no letter when nobody else held the id, for a repeated /start, or for a refused one', async () => {
    const tg = tgId();
    const { person, code, company } = await withLink();
    expect((await start(`/start ${code}`, { from: tg })).body).toMatchObject({ text: LINKED(person) });
    expect(await start(`/start ${code}`, { from: tg })).toEqual(reply(tg, ALREADY(person)));
    const again = await issue(person);
    expect(await start(`/start ${again.code}`, { from: tg })).toEqual(reply(tg, ALREADY(person)));
    // the code of another person used up by this Telegram account, then opened by another one: refused, nothing moves or is mailed
    const { person: other, code: otherCode, company: otherCompany } = await withLink();
    expect((await start(`/start ${otherCode}`, { from: tgId() })).body).toMatchObject({ text: LINKED(other) });
    expect(await start(`/start ${otherCode}`, { from: tg })).toEqual(reply(tg, TEXT.used));
    expect(await letters(company)).toEqual([]);
    expect(await letters(otherCompany)).toEqual([]);
  });

  it('the policy (0004-22): only that kind, only a company of the caller, only an account that holds a claimed id, only under the claim', async () => {
    const tg = tgId();
    const [holder, bystander, caller] = [await createPerson(db), await createPerson(db), await createPerson(db)];
    const holderCompany = await createCompany(db, holder);
    const company = await createCompany(db, caller);
    await plant(holder, String(tg));
    await plant(bystander, String(tgId()));
    await plant(caller, String(tg));
    const found: Record<string, string | null> = {};
    const run = db.user(caller.userId, async ({ query, savepoint }) => {
      const write = (orgId: string, kind: string, userId: string) =>
        stateOf(() =>
          savepoint(() => query('INSERT INTO outbox (org_id, kind, payload) VALUES ($1, $2, $3::jsonb)', [orgId, kind, JSON.stringify({ v: 1, userId, locale: 'ru' })])),
        );
      found['noClaim'] = await write(company.orgId, TELEGRAM_MOVED_KIND, holder.userId);
      await query('INSERT INTO telegram_claims (user_id, telegram_id) VALUES ($1, $2)', [caller.userId, String(tg)]);
      // the control: the same row passes under the claim, so every refusal below is the policy's
      found['right'] = await write(company.orgId, TELEGRAM_MOVED_KIND, holder.userId);
      found['notHolder'] = await write(company.orgId, TELEGRAM_MOVED_KIND, bystander.userId);
      found['self'] = await write(company.orgId, TELEGRAM_MOVED_KIND, caller.userId);
      found['otherKind'] = await write(company.orgId, 'notify', holder.userId);
      found['notMyCompany'] = await write(holderCompany.orgId, TELEGRAM_MOVED_KIND, holder.userId);
      found['unknownCompany'] = await write(uuidv7(), TELEGRAM_MOVED_KIND, holder.userId);
      await query('DELETE FROM telegram_claims WHERE user_id = $1', [caller.userId]);
      found['released'] = await write(company.orgId, TELEGRAM_MOVED_KIND, holder.userId);
      // nothing of this test stays: the transaction is rolled back
      throw new RolledBack('rolled back on purpose');
    });
    await expect(run).rejects.toBeInstanceOf(RolledBack);
    expect(found).toEqual({
      noClaim: '42501',
      right: null,
      notHolder: '42501',
      self: '42501',
      otherKind: '42501',
      notMyCompany: '42501',
      unknownCompany: '42501',
      released: '42501',
    });
    expect(await letters(company)).toEqual([]);
    expect(await letters(holderCompany)).toEqual([]);
  });
});
