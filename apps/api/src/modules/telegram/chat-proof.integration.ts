// The chat of a channel on the shared bot (T-372, owner answer to Q-114) against the real database of a slot: POST /telegram/chat-proofs
// issues a code (roles, other channels, a server without the shared bot), `/start@bot <code>` in a group, supergroup or channel of the
// shared bot confirms THAT chat (the chat id of the update replaces the stored one), once, before the expiry (exactly at it: expired), a
// newer code replaces an older one, wrong codes void the pending one after CHAT_PROOF_MAX_ATTEMPTS. Forged chat ids: a chat id typed in
// by a client is never confirmed, a PATCH that moves a confirmed chat drops the proof, a client cannot write the proof, a code posted in
// another chat confirms that other chat and never the typed one. Also a private chat, a bot, a company bot's path, a migration update,
// two posts of one code at once, the X8 banner, the channel answer and test, the list, and what is audited and logged.
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Global, type INestApplication, Module } from '@nestjs/common';
import { telegramWebhookSecret } from '@dozor/crypto/hmac';
import { parseKeyring } from '@dozor/crypto/keyring';
import { uuidv7 } from '@dozor/database/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addMember, appDatabase, type Company, createCompany, createPerson, itModule, KEY, type Person } from '../../../test/support.ts';
import { createApi } from '../../app/bootstrap.ts';
import type { ApiDatabase } from '../../app/index.ts';
import { createLogger } from '../../app/logger.ts';
import { TEST_ERRORS, type ChannelTester } from '../alerting/channel-test.ts';
import { alertingModule } from '../alerting/module.ts';
import { pendingTelegramBots } from '../alerting/telegram.ts';
import { REALTIME, type Realtime } from '../ws/module.ts';
import { CHAT_PROOF_MAX_ATTEMPTS, CHAT_PROOF_TTL_MS, issueChatProof } from './chat-proof.ts';
import { telegramModule } from './module.ts';
import { SECRET_HEADER } from './secret.ts';
import type { TelegramWebhookSettings } from './settings.ts';

const SECRET = 'dz_tg_chat_proof_integration_0123456789abc';
const BOT = 'dozor_it_bot';
const KEYRING = parseKeyring(KEY);
const SETTINGS: TelegramWebhookSettings = { sharedBotSecret: SECRET, legacyCallbackKeys: [], botUsername: BOT };
/** Chat ids of this file. */
let nextChat = -1_002_000_000_000 - Math.floor(Math.random() * 1_000_000) * 10;
const chatId = (): number => (nextChat -= 1);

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

/** The channel test never reaches a company bot here; a request would be a defect. */
const tester: ChannelTester = { test: () => Promise.reject(new Error('no test request is expected')) };

let db: ApiDatabase;
let app: INestApplication;
let base: string;
const logs: string[] = [];
let nowMs = Math.floor(Date.now() / 1000) * 1000;
let a: Company;
let b: Company;
let owner: Person;
let admin: Person;
let engineer: Person;
let limited: Person;
let bOwner: Person;

async function startApi(settings: TelegramWebhookSettings): Promise<{ app: INestApplication; base: string }> {
  const started = await createApi({
    database: db,
    keyring: KEYRING,
    clock: () => new Date(nowMs),
    logger: createLogger((_level, line) => logs.push(line)),
    modules: [
      itModule,
      { name: 'realtime-spy', module: RealtimeSpy },
      telegramModule(() => settings),
      { name: 'alerting', module: alertingModule({ tester, telegram: pendingTelegramBots }) },
    ],
  });
  await started.listen(0, '127.0.0.1');
  return { app: started, base: (await started.getUrl()).replace('[::1]', '127.0.0.1') };
}

interface Answer {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

async function call(path: string, who: Person, init: { method?: string; body?: unknown; org?: Company; at?: string } = {}): Promise<Answer> {
  const headers: Record<string, string> = { 'x-test-user': who.userId, 'x-dozor-org': (init.org ?? a).orgId };
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  if (init.method === 'POST') headers['idempotency-key'] = `it-proof-${randomUUID()}`;
  const response = await fetch(`${init.at ?? base}${path}`, { method: init.method ?? 'GET', headers, ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }) });
  const text = await response.text();
  return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>) };
}

const issue = (channelId: string, who: Person = admin, org: Company = a, at?: string) =>
  call('/api/v1/telegram/chat-proofs', who, { method: 'POST', body: { channel_id: channelId }, org, ...(at === undefined ? {} : { at }) });

async function codeOf(channelId: string): Promise<string> {
  const issued = await issue(channelId);
  expect(issued.status).toBe(200);
  return String(issued.body['code']);
}

interface Post {
  readonly chat: { id: number; type: string; title?: string };
  readonly from?: { id: number; is_bot?: boolean; language_code?: string } | null;
  readonly kind?: 'message' | 'channel_post';
  readonly bot?: string;
  readonly secret?: string;
  readonly extra?: Record<string, unknown>;
}

/** An update of Telegram on the webhook: a message (or a channel post) with `text`. */
async function post(text: string | undefined, where: Post): Promise<Answer> {
  const from = where.from === undefined ? { id: 7001, is_bot: false, first_name: 'Hidden', language_code: 'ru' } : where.from;
  const message = { message_id: 1, date: 1, chat: where.chat, ...(from === null ? {} : { from }), ...(text === undefined ? {} : { text }), ...where.extra };
  const response = await fetch(`${base}/api/v1/telegram/webhook/${where.bot ?? 'shared'}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [SECRET_HEADER]: where.secret ?? SECRET },
    body: JSON.stringify({ update_id: Math.floor(Math.random() * 1e9), [where.kind ?? 'message']: message }),
  });
  const raw = await response.text();
  return { status: response.status, body: raw === '' ? {} : (JSON.parse(raw) as Record<string, unknown>) };
}

const group = (id: number, title?: string) => ({ id, type: 'supergroup', ...(title === undefined ? {} : { title }) });
const command = (code: string) => `/start@${BOT} ${code}`;
const CONFIRMED = 'Dozor: этот чат подключён к уведомлениям компании «IT»';
const EXPIRED = 'Код подтверждения устарел. Получите новый в настройках канала Dozor';
const PRIVATE = 'Этот код подтверждает групповой чат или канал: добавьте бота туда и отправьте код там';
const reply = (chat: number, text: string): Answer => ({ status: 200, body: { method: 'sendMessage', chat_id: chat, text } });
const NOTHING: Answer = { status: 200, body: {} };

/** A telegram channel of the shared bot as the channels API creates it (a chat id typed in by the admin). */
async function sharedChannel(chat = String(chatId()), company: Company = a, who: Person = owner): Promise<string> {
  const created = await call('/api/v1/channels', who, { method: 'POST', body: { type: 'telegram', name: `Shared ${randomUUID().slice(0, 6)}`, config: { chat_id: chat } }, org: company });
  expect(created.status).toBe(201);
  return String(created.body['id']);
}

const configOf = async (channelId: string, company: Company = a): Promise<Record<string, unknown>> => {
  const [row] = await db.tenant(company.orgId, ({ query }) => query('SELECT config FROM notification_channels WHERE id = $1', [channelId]));
  return row?.['config'] as Record<string, unknown>;
};

const auditOf = (channelId: string, company: Company = a) =>
  db.tenant(company.orgId, ({ query }) => query('SELECT action, actor_type, actor_id, source, diff FROM audit_log WHERE object_id = $1 ORDER BY at, id', [channelId]));

const listed = async (channelId: string, who: Person = owner): Promise<Record<string, unknown> | undefined> => {
  const list = await call('/api/v1/telegram/chat-proofs', who);
  expect(list.status).toBe(200);
  return (list.body['items'] as Record<string, unknown>[]).find((item) => item['channel_id'] === channelId);
};

const testOf = (channelId: string) => call(`/api/v1/channels/${channelId}/test`, owner, { method: 'POST' });

beforeAll(async () => {
  db = appDatabase();
  [owner, admin, engineer, limited, bOwner] = await Promise.all([createPerson(db), createPerson(db), createPerson(db), createPerson(db), createPerson(db)]);
  a = await createCompany(db, owner);
  b = await createCompany(db, bOwner);
  await addMember(db, a, admin, 'admin');
  await addMember(db, a, engineer, 'engineer');
  await addMember(db, a, limited, 'admin', [a.envId]);
  ({ app, base } = await startApi(SETTINGS));
});

afterAll(async () => {
  await app.close();
  await db.close();
});

describe('POST /api/v1/telegram/chat-proofs', () => {
  it('answers the code, the command and the startgroup link of the shared bot; only the hash is stored; audited without the code', async () => {
    const channel = await sharedChannel();
    const issued = await issue(channel);
    expect(issued.status).toBe(200);
    expect(Object.keys(issued.body).sort()).toEqual(['code', 'expires_at', 'start_command', 'url']);
    const code = String(issued.body['code']);
    expect(code).toMatch(/^[A-Za-z0-9_-]{60}$/);
    expect(issued.body['start_command']).toBe(`/start@${BOT} ${code}`);
    expect(issued.body['url']).toBe(`https://t.me/${BOT}?startgroup=${code}`);
    expect(issued.body['expires_at']).toBe(new Date(nowMs + CHAT_PROOF_TTL_MS).toISOString());
    const config = await configOf(channel);
    const proof = config['chat_proof'] as { pending: { hash: string } };
    expect(proof.pending.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(proof).toEqual({ pending: { hash: proof.pending.hash, expires_at: nowMs + CHAT_PROOF_TTL_MS, attempts: 0 } });
    expect(JSON.stringify(config)).not.toContain(code);
    const audit = await auditOf(channel);
    expect(audit.at(-1)).toMatchObject({ action: 'telegram.chatProof.issue', actor_type: 'user', actor_id: admin.userId, source: 'web' });
    expect(JSON.stringify(audit)).not.toContain(code);
    expect(logs.join('\n')).not.toContain(code);
    // the channel answer never shows the proof
    const channels = await call('/api/v1/channels', owner);
    const shown = (channels.body as unknown as { id: string; config: Record<string, unknown> }[]).find((c) => c.id === channel);
    expect(shown?.config).toEqual({ chat_id: config['chat_id'] });
    expect(await listed(channel)).toEqual({
      channel_id: channel,
      confirmed: false,
      confirmed_at: null,
      chat_title: null,
      chat_type: null,
      code_expires_at: new Date(nowMs + CHAT_PROOF_TTL_MS).toISOString(),
    });
  });

  it('is for admins of the whole company, for telegram channels of the shared bot of the own company only', async () => {
    const channel = await sharedChannel();
    expect((await issue(channel, engineer)).status).toBe(403);
    const env = await issue(channel, limited);
    expect(env.status).toBe(403);
    expect(env.body).toMatchObject({ error: { code: 'env_scope_denied' } });
    expect((await call('/api/v1/telegram/chat-proofs', limited)).body).toMatchObject({ error: { code: 'env_scope_denied' } });
    expect((await issue(uuidv7())).body).toMatchObject({ error: { code: 'not_found' } });
    // a channel of company B, asked for in company A
    const ofB = await sharedChannel(String(chatId()), b, bOwner);
    expect((await issue(ofB)).body).toMatchObject({ error: { code: 'not_found' } });
    expect(await configOf(ofB, b)).not.toHaveProperty('chat_proof');
    const email = await call('/api/v1/channels', owner, { method: 'POST', body: { type: 'email', name: 'Mail', config: { addresses: ['ops@example.com'] } } });
    expect((await issue(String(email.body['id']))).body).toMatchObject({ error: { code: 'validation_failed', field: 'body.channel_id' } });
    const own = uuidv7();
    await db.tenant(a.orgId, ({ query }) =>
      query(`INSERT INTO notification_channels (org_id, id, type, name, config) VALUES ($1, $2, 'telegram', 'Own bot', $3)`, [a.orgId, own, JSON.stringify({ chat_id: '-100500', bot_token: { secret: 'bot' } })]),
    );
    expect((await issue(own)).body).toMatchObject({ error: { code: 'validation_failed', field: 'body.channel_id' } });
    // the body names a channel only; a chat id is refused
    const typed = await call('/api/v1/telegram/chat-proofs', admin, { method: 'POST', body: { channel_id: channel, chat_id: '-100123' } });
    expect(typed.status).toBe(400);
    expect(await configOf(channel)).not.toHaveProperty('chat_proof');
  });

  it('answers 503 without the shared bot (no username, or no webhook secret) and stores nothing', async () => {
    const channel = await sharedChannel();
    for (const settings of [
      { ...SETTINGS, botUsername: null },
      { ...SETTINGS, sharedBotSecret: null },
    ]) {
      const other = await startApi(settings);
      try {
        expect((await issue(channel, admin, a, other.base)).body).toMatchObject({ error: { code: 'unavailable' } });
      } finally {
        await other.app.close();
      }
    }
    expect(await configOf(channel)).not.toHaveProperty('chat_proof');
  });
});

describe('the code posted in the chat (POST /api/v1/telegram/webhook/shared)', () => {
  it('confirms the chat of the update: its id replaces the typed one; the shared bot answers there; audited as telegram, nothing of the chat', async () => {
    const typed = String(chatId());
    const channel = await sharedChannel(typed);
    expect((await testOf(channel)).body).toEqual({ ok: false, error: TEST_ERRORS.chatUnconfirmed });
    const code = await codeOf(channel);
    const chat = chatId();
    // the title is chosen by the owner of the chat: kept cleaned (no bidi override, no zero-width character, no line break)
    expect(await post(command(code), { chat: group(chat, '\u202eDuty\u200b\nroom') })).toEqual(reply(chat, CONFIRMED));
    const config = await configOf(channel);
    expect(config).toEqual({ chat_id: String(chat), chat_proof: { confirmed: { chat_id: String(chat), at: nowMs, title: 'Duty room', type: 'supergroup' } } });
    expect(await listed(channel)).toEqual({
      channel_id: channel,
      confirmed: true,
      confirmed_at: new Date(nowMs).toISOString(),
      chat_title: 'Duty room',
      chat_type: 'supergroup',
      code_expires_at: null,
    });
    expect((await testOf(channel)).body).toEqual({ ok: false, error: TEST_ERRORS.sharedBot });
    const audit = await auditOf(channel);
    expect(audit.at(-1)).toMatchObject({ action: 'telegram.chatProof.confirm', actor_type: 'system', actor_id: null, source: 'telegram' });
    expect(audit.at(-1)?.['diff']).toEqual({ after: { confirmed: true, chat_changed: true, chat_type: 'supergroup' } });
    const seen = `${JSON.stringify(audit)}\n${logs.join('\n')}`;
    for (const secret of [String(chat), typed, code, 'Duty']) expect(seen).not.toContain(secret);
  });

  it('works once: the same code again, here or in another chat, is answered with nothing and changes nothing', async () => {
    const channel = await sharedChannel();
    const code = await codeOf(channel);
    const chat = chatId();
    expect(await post(command(code), { chat: group(chat) })).toEqual(reply(chat, CONFIRMED));
    const after = await configOf(channel);
    const audits = (await auditOf(channel)).length;
    expect(await post(command(code), { chat: group(chat) })).toEqual(NOTHING);
    expect(await post(command(code), { chat: group(chatId()) })).toEqual(NOTHING);
    expect(await configOf(channel)).toEqual(after);
    expect(await auditOf(channel)).toHaveLength(audits);
  });

  it('a chat id typed in is never confirmed; a code posted in another chat confirms that chat, never the typed one', async () => {
    const victim = String(chatId());
    const channel = await sharedChannel(victim);
    expect(await listed(channel)).toMatchObject({ confirmed: false });
    const code = await codeOf(channel);
    const own = chatId();
    expect(await post(command(code), { chat: group(own) })).toEqual(reply(own, CONFIRMED));
    const config = await configOf(channel);
    expect(config['chat_id']).toBe(String(own));
    expect(JSON.stringify(config)).not.toContain(victim);
  });

  it('a PATCH that moves a confirmed chat to a typed chat id drops the confirmation; the same chat with a new topic keeps it', async () => {
    const channel = await sharedChannel();
    const code = await codeOf(channel);
    const chat = String(chatId());
    await post(command(code), { chat: group(Number(chat)) });
    const topic = await call(`/api/v1/channels/${channel}`, owner, { method: 'PATCH', body: { type: 'telegram', config: { chat_id: chat, topic_id: 7 } } });
    expect(topic.status).toBe(200);
    expect(topic.body['config']).toEqual({ chat_id: chat, topic_id: 7 });
    expect(await listed(channel)).toMatchObject({ confirmed: true });
    const renamed = await call(`/api/v1/channels/${channel}`, owner, { method: 'PATCH', body: { type: 'telegram', name: 'Renamed' } });
    expect(renamed.status).toBe(200);
    expect(await listed(channel)).toMatchObject({ confirmed: true });
    const victim = String(chatId());
    const moved = await call(`/api/v1/channels/${channel}`, owner, { method: 'PATCH', body: { type: 'telegram', config: { chat_id: victim } } });
    expect(moved.status).toBe(200);
    expect(await configOf(channel)).toEqual({ chat_id: victim });
    expect(await listed(channel)).toMatchObject({ confirmed: false });
    expect((await testOf(channel)).body).toEqual({ ok: false, error: TEST_ERRORS.chatUnconfirmed });
    // moving it back does not confirm it again: a new code is needed
    await call(`/api/v1/channels/${channel}`, owner, { method: 'PATCH', body: { type: 'telegram', config: { chat_id: chat } } });
    expect(await listed(channel)).toMatchObject({ confirmed: false });
  });

  it('a client cannot write the proof: a config with chat_proof is refused on create and on change', async () => {
    const forged = { chat_id: '-100424242', chat_proof: { confirmed: { chat_id: '-100424242', at: nowMs } } };
    const created = await call('/api/v1/channels', owner, { method: 'POST', body: { type: 'telegram', name: 'Forged', config: forged } });
    expect(created.status).toBe(400);
    const channel = await sharedChannel();
    const changed = await call(`/api/v1/channels/${channel}`, owner, { method: 'PATCH', body: { type: 'telegram', config: forged } });
    expect(changed.status).toBe(400);
    expect(await configOf(channel)).not.toHaveProperty('chat_proof');
  });

  it('a guessed code for the channel counts an attempt and confirms nothing; the pending code is voided at the limit', async () => {
    const victim = chatId();
    const channel = await sharedChannel(String(victim));
    const real = await codeOf(channel);
    for (let attempt = 1; attempt <= CHAT_PROOF_MAX_ATTEMPTS; attempt += 1) {
      // the company and the channel are right, the secret is not: what somebody who knows both ids can post
      const guess = issueChatProof(a.orgId, channel, nowMs).code.expose();
      expect(await post(command(guess), { chat: group(victim) })).toEqual(NOTHING);
      const proof = (await configOf(channel))['chat_proof'];
      if (attempt < CHAT_PROOF_MAX_ATTEMPTS) expect(proof).toMatchObject({ pending: { attempts: attempt } });
      else expect(proof).toBeUndefined();
    }
    const refused = (await auditOf(channel)).filter((row) => row['action'] === 'telegram.chatProof.refuse');
    expect(refused.map((row) => row['diff'])).toEqual(
      Array.from({ length: CHAT_PROOF_MAX_ATTEMPTS }, (_, i) => ({ after: { attempts: i + 1, voided: i + 1 === CHAT_PROOF_MAX_ATTEMPTS } })),
    );
    // the real code no longer works, and nothing more is written for further guesses
    expect(await post(command(real), { chat: group(chatId()) })).toEqual(NOTHING);
    expect(await post(command(issueChatProof(a.orgId, channel, nowMs).code.expose()), { chat: group(victim) })).toEqual(NOTHING);
    expect((await auditOf(channel)).filter((row) => row['action'] === 'telegram.chatProof.refuse')).toHaveLength(CHAT_PROOF_MAX_ATTEMPTS);
    expect(await listed(channel)).toEqual({ channel_id: channel, confirmed: false, confirmed_at: null, chat_title: null, chat_type: null, code_expires_at: null });
  });

  it('a code of company A that names a channel of company B, or a channel that does not exist, confirms nothing', async () => {
    const ofB = await sharedChannel(String(chatId()), b, bOwner);
    const issuedB = await issue(ofB, bOwner, b);
    expect(issuedB.status).toBe(200);
    const before = await configOf(ofB, b);
    // the code carries company A and the channel of B (a crafted code): the scope of A does not see the channel
    expect(await post(command(issueChatProof(a.orgId, ofB, nowMs).code.expose()), { chat: group(chatId()) })).toEqual(NOTHING);
    expect(await post(command(issueChatProof(a.orgId, uuidv7(), nowMs).code.expose()), { chat: group(chatId()) })).toEqual(NOTHING);
    expect(await post(command(issueChatProof(uuidv7(), uuidv7(), nowMs).code.expose()), { chat: group(chatId()) })).toEqual(NOTHING);
    expect(await configOf(ofB, b)).toEqual(before);
  });

  it('only the newest code works: an older one counts as a wrong code', async () => {
    const channel = await sharedChannel();
    const older = await codeOf(channel);
    const newer = await codeOf(channel);
    expect(await post(command(older), { chat: group(chatId()) })).toEqual(NOTHING);
    expect((await configOf(channel))['chat_proof']).toMatchObject({ pending: { attempts: 1 } });
    const chat = chatId();
    expect(await post(command(newer), { chat: group(chat) })).toEqual(reply(chat, CONFIRMED));
  });

  it('expires by the clock of the API: a moment before it confirms, exactly at it is answered as expired and changes nothing', async () => {
    const late = await sharedChannel();
    const lateCode = await codeOf(late);
    const early = await sharedChannel();
    const earlyCode = await codeOf(early);
    const issuedAt = nowMs;
    try {
      nowMs = issuedAt + CHAT_PROOF_TTL_MS - 1;
      const chat = chatId();
      expect(await post(command(earlyCode), { chat: group(chat) })).toEqual(reply(chat, CONFIRMED));
      nowMs = issuedAt + CHAT_PROOF_TTL_MS;
      const before = await configOf(late);
      const lateChat = chatId();
      expect(await post(command(lateCode), { chat: group(lateChat) })).toEqual(reply(lateChat, EXPIRED));
      expect(await configOf(late)).toEqual(before);
      // a guess against an expired code is not answered and not counted
      expect(await post(command(issueChatProof(a.orgId, late, nowMs).code.expose()), { chat: group(lateChat) })).toEqual(NOTHING);
      expect(await configOf(late)).toEqual(before);
    } finally {
      nowMs = issuedAt;
    }
  });

  it('in a private chat is answered with a hint and uses nothing; the code still works in a group', async () => {
    const channel = await sharedChannel();
    const code = await codeOf(channel);
    expect(await post(command(code), { chat: { id: 7001, type: 'private' } })).toEqual(reply(7001, PRIVATE));
    expect((await configOf(channel))['chat_proof']).toMatchObject({ pending: { attempts: 0 } });
    const chat = chatId();
    expect(await post(command(code), { chat: { id: chat, type: 'group' } })).toEqual(reply(chat, CONFIRMED));
  });

  it('a post of a bot, a code on the path of a company bot, and a migration update change nothing', async () => {
    const channel = await sharedChannel();
    const code = await codeOf(channel);
    const before = await configOf(channel);
    expect(await post(command(code), { chat: group(chatId()), from: { id: 999, is_bot: true } })).toEqual(NOTHING);
    // a company bot's webhook (its own secret): the code of a shared-bot channel is not read there
    expect(await post(command(code), { chat: group(chatId()), bot: channel, secret: telegramWebhookSecret(KEYRING, channel).expose() })).toEqual(NOTHING);
    // Telegram moved a group to a supergroup: the update is not followed (the chat must be confirmed again)
    expect(await post(undefined, { chat: { id: chatId(), type: 'group' }, extra: { migrate_to_chat_id: chatId() } })).toEqual(NOTHING);
    expect(await configOf(channel)).toEqual(before);
  });

  it('a post in a Telegram channel confirms that channel (no sender in the update)', async () => {
    const channel = await sharedChannel();
    const code = await codeOf(channel);
    const chat = chatId();
    expect(await post(command(code), { chat: { id: chat, type: 'channel' }, from: null, kind: 'channel_post' })).toEqual(reply(chat, CONFIRMED));
    expect(await listed(channel)).toMatchObject({ confirmed: true });
    expect((await auditOf(channel)).at(-1)?.['diff']).toEqual({ after: { confirmed: true, chat_changed: true, chat_type: 'channel' } });
  });

  it('two posts of one code at once: one confirms, the other confirms nothing', async () => {
    const channel = await sharedChannel();
    const code = await codeOf(channel);
    const [first, second] = [chatId(), chatId()];
    const answers = await Promise.all([post(command(code), { chat: group(first) }), post(command(code), { chat: group(second) })]);
    const confirmed = answers.filter((answer) => answer.body['method'] === 'sendMessage');
    expect(confirmed).toHaveLength(1);
    expect(answers.filter((answer) => answer.status === 200 && Object.keys(answer.body).length === 0)).toHaveLength(1);
    const chat = String((await configOf(channel))['chat_id']);
    expect([String(first), String(second)]).toContain(chat);
    expect(confirmed[0]?.body['chat_id']).toBe(Number(chat));
    expect((await auditOf(channel)).filter((row) => row['action'] === 'telegram.chatProof.confirm')).toHaveLength(1);
  });

  it('a new chat clears the X8 banner of the old one; the same chat confirmed again keeps it', async () => {
    const channel = await sharedChannel();
    const mark = () =>
      db.tenant(a.orgId, ({ query }) =>
        query(`INSERT INTO telegram_chat_problems (org_id, channel_id, problem, since, last_seen_at) VALUES ($1, $2, 'bot_removed', now(), now())`, [a.orgId, channel]),
      );
    const banner = () => db.tenant(a.orgId, ({ query }) => query('SELECT 1 FROM telegram_chat_problems WHERE channel_id = $1', [channel]));
    await mark();
    const chat = chatId();
    await post(command(await codeOf(channel)), { chat: group(chat) });
    expect(await banner()).toHaveLength(0);
    await mark();
    expect(await post(command(await codeOf(channel)), { chat: group(chat) })).toEqual(reply(chat, CONFIRMED));
    expect(await banner()).toHaveLength(1);
    expect((await auditOf(channel)).at(-1)?.['diff']).toEqual({ after: { confirmed: true, chat_changed: false, chat_type: 'supergroup' } });
  });

  it('a new code keeps the confirmed chat working until the new code confirms another chat', async () => {
    const channel = await sharedChannel();
    const chat = chatId();
    await post(command(await codeOf(channel)), { chat: group(chat) });
    await codeOf(channel);
    expect(await listed(channel)).toMatchObject({ confirmed: true });
    expect((await configOf(channel))['chat_id']).toBe(String(chat));
  });

  it('a leaked code moves the channel to the chat of whoever posts it: the list names that chat, the audit says the chat changed', async () => {
    const channel = await sharedChannel();
    const ops = chatId();
    await post(command(await codeOf(channel)), { chat: group(ops, 'Ops') });
    expect(await listed(channel)).toMatchObject({ confirmed: true, chat_title: 'Ops', chat_type: 'supergroup' });
    const leaked = await codeOf(channel);
    const stranger = chatId();
    expect(await post(command(leaked), { chat: { id: stranger, type: 'channel', title: 'Not yours' }, from: null, kind: 'channel_post' })).toEqual(reply(stranger, CONFIRMED));
    expect(await listed(channel)).toMatchObject({ confirmed: true, chat_title: 'Not yours', chat_type: 'channel', confirmed_at: new Date(nowMs).toISOString() });
    expect((await auditOf(channel)).at(-1)?.['diff']).toEqual({ after: { confirmed: true, chat_changed: true, chat_type: 'channel' } });
  });

  it('a forwarded post or an automatic forward of a linked channel confirms nothing and uses no attempt; the code still works when posted', async () => {
    const channel = await sharedChannel();
    const code = await codeOf(channel);
    const before = await configOf(channel);
    for (const extra of [
      { forward_origin: { type: 'user', date: 1, sender_user: { id: 5, is_bot: false, first_name: 'A' } } },
      { forward_origin: { type: 'channel', date: 1, chat: { id: -100, type: 'channel' }, message_id: 1 } },
      { forward_from: { id: 5, is_bot: false, first_name: 'A' }, forward_date: 1 },
      { forward_from_chat: { id: -100, type: 'channel' }, forward_date: 1 },
      { forward_sender_name: 'Hidden', forward_date: 1 },
      { is_automatic_forward: true },
      { forward_origin: 'odd' },
    ]) {
      expect(await post(command(code), { chat: group(chatId()), extra }), JSON.stringify(extra)).toEqual(NOTHING);
    }
    expect(await post(command(code), { chat: { id: chatId(), type: 'channel' }, from: null, kind: 'channel_post', extra: { forward_origin: { type: 'hidden_user', date: 1, sender_user_name: 'X' } } })).toEqual(NOTHING);
    expect(await configOf(channel)).toEqual(before);
    const chat = chatId();
    expect(await post(command(code), { chat: group(chat), extra: { is_automatic_forward: false } })).toEqual(reply(chat, CONFIRMED));
  });

  it('a confirmation in another chat drops the forum topic of the old chat; the same chat keeps it', async () => {
    const typed = String(chatId());
    const created = await call('/api/v1/channels', owner, { method: 'POST', body: { type: 'telegram', name: `Topic ${randomUUID().slice(0, 6)}`, config: { chat_id: typed, topic_id: 7 } } });
    expect(created.status).toBe(201);
    const channel = String(created.body['id']);
    const same = Number(typed);
    expect(await post(command(await codeOf(channel)), { chat: group(same) })).toEqual(reply(same, CONFIRMED));
    expect(await configOf(channel)).toMatchObject({ chat_id: typed, topic_id: 7 });
    expect((await auditOf(channel)).at(-1)?.['diff']).toEqual({ after: { confirmed: true, chat_changed: false, chat_type: 'supergroup' } });
    const other = chatId();
    expect(await post(command(await codeOf(channel)), { chat: group(other) })).toEqual(reply(other, CONFIRMED));
    const config = await configOf(channel);
    expect(config['chat_id']).toBe(String(other));
    expect(config).not.toHaveProperty('topic_id');
    expect((await auditOf(channel)).at(-1)?.['diff']).toEqual({ after: { confirmed: true, chat_changed: true, chat_type: 'supergroup', topic_cleared: true } });
    const shown = (await call('/api/v1/channels', owner)).body as unknown as { id: string; config: Record<string, unknown> }[];
    expect(shown.find((c) => c.id === channel)?.config).toEqual({ chat_id: String(other) });
  });

  it('reads `/start@<bot>` only for the configured bot (any letter case): a command for another bot uses nothing', async () => {
    const channel = await sharedChannel();
    const code = await codeOf(channel);
    const before = await configOf(channel);
    for (const text of [`/start@other_bot ${code}`, `/start@${BOT}x ${code}`]) expect(await post(text, { chat: group(chatId()) }), text.slice(0, 30)).toEqual(NOTHING);
    expect(await configOf(channel)).toEqual(before);
    const chat = chatId();
    expect(await post(`/start@${BOT.toUpperCase()} ${code}`, { chat: group(chat) })).toEqual(reply(chat, CONFIRMED));
  });
});
