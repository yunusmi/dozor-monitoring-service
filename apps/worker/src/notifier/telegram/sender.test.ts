import { randomBytes } from 'node:crypto';
import { encrypt } from '@dozor/crypto/envelope';
import { decodeTelegramCallback, verifyTelegramCallback } from '@dozor/crypto/hmac';
import { parseKeyring } from '@dozor/crypto/keyring';
import { Secret } from '@dozor/crypto/redact';
import { describe, expect, it } from 'vitest';
import type { TakenRow } from '../core/consumer.ts';
import { fakeQuery, fakeTenant, memoryLogger } from '../core/fakes.test-support.ts';
import { type Delivery, type Notice, oncallSwapPayload } from '../core/payload.ts';
import { digestPayload } from '../digest/payload.ts';
import type { TelegramFetch } from './api.ts';
import { CHAT_REFUSED_RETRY_MS, TelegramSender } from './sender.ts';
import type { ChatProblemStore } from './state.ts';

const ORG = '01890000-0000-7000-8000-000000000001';
const INCIDENT = '01890000-0000-7000-8000-000000000002';
const ENV = '01890000-0000-7000-8000-000000000003';
const CHANNEL = '01890000-0000-7000-8000-0000000000a1';
const USER = '01890000-0000-7000-8000-0000000000b1';
const CONTACT = '01890000-0000-7000-8000-0000000000c1';
const SECRET_ID = '01890000-0000-7000-8000-0000000000d1';
const NOW = Date.UTC(2026, 11, 5, 12, 0);
const SHARED = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsawQ';
const COMPANY = '987654321:BBHdqTcvCH1vGWJxfSeofSAs0K5PALDsawZ';
/** A key of the T-053 TELEGRAM_CALLBACK_KEYS: since T-301 the worker never signs with it. */
const LEGACY_KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 11));
const KEYRING = `k1:active:${randomBytes(32).toString('base64')}`;
const CHAT = '-1001234567890';
const PERSON_CHAT = '555000111';
const FROM = '01890000-0000-7000-8000-0000000000b2';
/**
 * A channel of the shared bot whose chat is confirmed (T-372), in the form the API writes it (apps/api telegram chat-proof.ts
 * withChatProof): the chat a code was posted in, the time; a pending code next to it changes nothing.
 */
const CONFIRMED_SHARED = {
  chat_id: CHAT,
  topic_id: 42,
  chat_proof: { confirmed: { chat_id: CHAT, at: NOW }, pending: { hash: 'a'.repeat(64), expires_at: NOW + 600_000, attempts: 1 } },
};

interface Setup {
  readonly config?: Record<string, unknown>;
  readonly status?: string;
  readonly contactVerified?: boolean;
  readonly answer?: { status: number; body: unknown };
  readonly sharedBot?: string | null;
  readonly locale?: unknown;
}

function setup(options: Setup = {}) {
  const keyring = parseKeyring(KEYRING);
  const envelope = encrypt(keyring, { purpose: 'secret-value', orgId: ORG, secretId: SECRET_ID, environmentId: null }, new Secret(COMPANY));
  const { query, statements } = fakeQuery(
    () => NOW,
    (sql) => {
      if (sql.includes('FROM notification_channels')) return [{ id: CHANNEL, type: 'telegram', enabled: true, config: options.config ?? CONFIRMED_SHARED }];
      if (sql.includes('FROM user_contacts')) return [{ id: CONTACT, type: 'telegram', value: PERSON_CHAT, verified_at: options.contactVerified === false ? null : new Date(NOW) }];
      if (sql.includes('SELECT u.id, u.name')) return [{ id: FROM, name: 'Anna <b>' }];
      if (sql.includes('FROM users u')) return [{ locale: options.locale }];
      if (sql.includes('FROM schedules')) return [{ name: 'Backend & Ops' }];
      if (sql.includes('FROM secrets')) return [{ secret_id: SECRET_ID, env_id: null, value_enc: envelope }];
      if (sql.includes('SELECT timezone FROM orgs')) return [{ timezone: 'Europe/Moscow' }];
      if (sql.includes('FROM environments e')) return [{ service_name: 'gateway', env_name: 'Prod' }];
      if (sql.includes('FROM incidents i'))
        return [
          {
            id: INCIDENT,
            number: 12,
            title: 'API down',
            status: options.status ?? 'triggered',
            severity: 'critical',
            env_id: ENV,
            env_name: 'Prod',
            service_name: 'API',
            started_at: new Date(NOW),
            escalation_policy_snapshot: {},
            escalation_plan_base: 0,
            escalation_level: 0,
          },
        ];
      return undefined;
    },
  );
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const answer = options.answer ?? { status: 200, body: { ok: true, result: { message_id: 1 } } };
  const fetch: TelegramFetch = (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) as Record<string, unknown> });
    return Promise.resolve(new Response(JSON.stringify(answer.body), { status: answer.status }));
  };
  const marks: { kind: 'mark' | 'clear'; channelId: string; problem?: string }[] = [];
  const store: ChatProblemStore = {
    mark: (_q, _org, channelId, problem) => {
      marks.push({ kind: 'mark', channelId, problem });
      return Promise.resolve();
    },
    clear: (_q, _org, channelId) => {
      marks.push({ kind: 'clear', channelId });
      return Promise.resolve();
    },
  };
  const logger = memoryLogger();
  const sender = new TelegramSender({
    app: fakeTenant(query),
    logger,
    keyring,
    fetch,
    chatProblems: store,
    settings: { sharedBotToken: options.sharedBot === undefined ? SHARED : options.sharedBot, openUrlBase: 'https://app.dozor.example' },
  });
  return { sender, calls, marks, logger, statements };
}

function row(target: Delivery['target'], options: { cancelOnAck?: boolean; event?: Delivery['event'] } = {}): TakenRow {
  const payload = {
    v: 1,
    source: 'delivery',
    parent: '70',
    key: 'k',
    channel: 'telegram',
    event: options.event ?? 'critical',
    subject: { type: 'incident', incidentId: INCIDENT, envId: ENV, severity: 'critical', reason: 'opened', audience: 'step0' },
    target,
    cancelOnAck: options.cancelOnAck ?? false,
  };
  return {
    orgId: ORG,
    id: '77',
    kind: 'notify',
    attempts: 0,
    maxAttempts: 5,
    createdAtMs: NOW,
    dueAtMs: null,
    nowMs: NOW,
    // core/payload.ts lists telegram with the follow-up of T-053; the sender reads the channel at run time
    message: { kind: 'delivery', payload: payload as unknown as Delivery },
  };
}

const toChannel = { type: 'channel', channelId: CHANNEL } as const;
const toContact = { type: 'contact', userId: USER, contactId: CONTACT } as const;
const signal = new AbortController().signal;

describe('TelegramSender', () => {
  it('sends to the chat and topic of the channel with «Беру» (a signed chat button) and «Открыть», with the shared bot', async () => {
    const t = setup();
    expect(await t.sender.handle(row(toChannel), signal)).toEqual({ kind: 'sent' });
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0]?.url).toBe(`https://api.telegram.org/bot${SHARED}/sendMessage`);
    const body = t.calls[0]?.body ?? {};
    expect(body).toMatchObject({ chat_id: CHAT, message_thread_id: 42, parse_mode: 'HTML' });
    expect(String(body['text'])).toContain('#12');
    const [ack, open] = (body['reply_markup'] as { inline_keyboard: { text: string; callback_data?: string; url?: string }[][] }).inline_keyboard[0] ?? [];
    expect(ack?.text).toBe('Беру');
    expect(open).toEqual({ text: 'Открыть', url: `https://app.dozor.example/incidents/${INCIDENT}` });
    // T-301: signed under the keyring of the worker (the same ENCRYPTION_KEY as the API's), never with a legacy key
    const claim = decodeTelegramCallback(ack?.callback_data);
    expect(claim).toMatchObject({ format: 'keyring', kind: 'chat', orgId: ORG, incidentId: INCIDENT });
    expect(claim !== null && verifyTelegramCallback(parseKeyring(KEYRING), claim, null)).toBe(true);
    expect(claim !== null && verifyTelegramCallback(parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`), claim, null, [LEGACY_KEY])).toBe(false);
    expect(t.marks).toEqual([{ kind: 'clear', channelId: CHANNEL }]);
  });

  it('a personal contact gets a button bound to its person, in its private chat', async () => {
    const t = setup();
    expect(await t.sender.handle(row(toContact), signal)).toEqual({ kind: 'sent' });
    expect(t.calls[0]?.body['chat_id']).toBe(PERSON_CHAT);
    const markup = t.calls[0]?.body['reply_markup'] as { inline_keyboard: { callback_data?: string }[][] };
    const claim = decodeTelegramCallback(markup.inline_keyboard[0]?.[0]?.callback_data);
    expect(claim).toMatchObject({ format: 'keyring', kind: 'personal' });
    expect(claim !== null && verifyTelegramCallback(parseKeyring(KEYRING), claim, USER)).toBe(true);
    expect(claim !== null && verifyTelegramCallback(parseKeyring(KEYRING), claim, '01890000-0000-7000-8000-0000000000b2')).toBe(false);
  });

  it('a person gets the text in their language: en is English, ru and anything else Russian', async () => {
    const english = setup({ locale: 'en' });
    await english.sender.handle(row(toContact), signal);
    expect(String(english.calls[0]?.body['text'])).toBe('<b>Critical incident #12: API down</b>\nService: API\nEnvironment: Prod\nStarted: 2026-12-05T12:00:00.000Z');
    expect(english.statements.filter((s) => s.sql.includes('FROM users u'))).toHaveLength(1);
    for (const locale of ['ru', null, undefined, 'de', 5, 'EN']) {
      const t = setup({ locale });
      await t.sender.handle(row(toContact), signal);
      expect(String(t.calls[0]?.body['text'])).toContain('<b>Критический инцидент #12: API down</b>\nСервис: API');
    }
  });

  // T-326: the buttons follow the language of the person, like the text above them
  it('an en contact gets «Take it» / «Open»; a ru contact and a chat of the company keep «Беру» / «Открыть»', async () => {
    const labels = (t: ReturnType<typeof setup>): unknown =>
      (t.calls[0]?.body['reply_markup'] as { inline_keyboard: { text: string }[][] } | undefined)?.inline_keyboard[0]?.map((b) => b.text);
    const english = setup({ locale: 'en' });
    expect(await english.sender.handle(row(toContact), signal)).toEqual({ kind: 'sent' });
    expect(labels(english)).toEqual(['Take it', 'Open']);
    const russian = setup({ locale: 'ru' });
    await russian.sender.handle(row(toContact), signal);
    expect(labels(russian)).toEqual(['Беру', 'Открыть']);
    const chat = setup({ locale: 'en' });
    await chat.sender.handle(row(toChannel), signal);
    expect(labels(chat)).toEqual(['Беру', 'Открыть']);
  });

  // T-326: a delivery cancelled by the acknowledgement reads nothing it does not need, the language among it
  it('the language is read after the acknowledgement check: a cancelled personal step never reads it', async () => {
    const t = setup({ status: 'acknowledged', locale: 'en' });
    expect(await t.sender.handle(row(toContact, { cancelOnAck: true }), signal)).toEqual({ kind: 'cancelled', reason: 'incident_acknowledged' });
    expect(t.statements.some((s) => s.sql.includes('FROM users u'))).toBe(false);
    expect(t.calls).toEqual([]);
    // the control: a step that goes out reads it once, after the incident
    const sent = setup({ locale: 'en' });
    expect(await sent.sender.handle(row(toContact, { cancelOnAck: true }), signal)).toEqual({ kind: 'sent' });
    const order = sent.statements.map((s) => s.sql);
    expect(order.filter((sql) => sql.includes('FROM users u'))).toHaveLength(1);
    expect(order.findIndex((sql) => sql.includes('FROM users u'))).toBeGreaterThan(order.findIndex((sql) => sql.includes('FROM incidents i')));
  });

  // T-326: the round branch builds its facts apart from the incident branch; both carry the language of the person
  it('a round_invalid page to a person is in their language and has no keyboard; to a chat of the company it is Russian', async () => {
    const subject = { type: 'round_invalid', checkId: INCIDENT, envId: ENV, roundAt: NOW, field: 'incident.status' } as const;
    const round = (target: Delivery['target']): TakenRow => {
      const base = row(target, { event: 'round_invalid' });
      if (base.message.kind !== 'delivery') throw new Error('a delivery was expected');
      return { ...base, message: { kind: 'delivery', payload: { ...base.message.payload, subject } } };
    };
    const english = setup({ locale: 'en' });
    expect(await english.sender.handle(round(toContact), signal)).toEqual({ kind: 'sent' });
    expect(String(english.calls[0]?.body['text'])).toBe(
      '<b>Check is not working: invalid round data: gateway</b>\nService: gateway\nEnvironment: Prod\nStarted: 2026-12-05T12:00:00.000Z',
    );
    expect(english.calls[0]?.body).not.toHaveProperty('reply_markup');
    const russian = setup({ locale: 'ru' });
    await russian.sender.handle(round(toContact), signal);
    expect(String(russian.calls[0]?.body['text'])).toMatch(/^<b>Проверка не работает: неверные данные раунда: gateway<\/b>\nСервис: gateway/);
    const chat = setup({ locale: 'en' });
    await chat.sender.handle(round(toChannel), signal);
    expect(String(chat.calls[0]?.body['text'])).toMatch(/^<b>Проверка не работает: неверные данные раунда: gateway<\/b>/);
    expect(chat.statements.some((s) => s.sql.includes('FROM users u'))).toBe(false);
  });

  it('a company chat has no language: Russian, and no user locale is read', async () => {
    const t = setup({ locale: 'en' });
    await t.sender.handle(row(toChannel), signal);
    expect(String(t.calls[0]?.body['text'])).toContain('<b>Критический инцидент #12: API down</b>');
    expect(t.statements.some((s) => s.sql.includes('FROM users u'))).toBe(false);
  });

  it('INTERIM Q-11: a channel naming a bot secret sends with that company bot', async () => {
    const t = setup({ config: { chat_id: CHAT, bot_token: { secret: 'telegram-bot-token' } } });
    expect(await t.sender.handle(row(toChannel), signal)).toEqual({ kind: 'sent' });
    expect(t.calls[0]?.url).toBe(`https://api.telegram.org/bot${COMPANY}/sendMessage`);
  });

  it('an acknowledged incident gets no «Беру»; a later personal step is cancelled', async () => {
    const t = setup({ status: 'acknowledged' });
    await t.sender.handle(row(toChannel, { event: 'escalation' }), signal);
    const markup = t.calls[0]?.body['reply_markup'] as { inline_keyboard: { text: string }[][] };
    expect(markup.inline_keyboard[0]?.map((b) => b.text)).toEqual(['Открыть']);
    expect(await t.sender.handle(row(toContact, { cancelOnAck: true }), signal)).toEqual({ kind: 'cancelled', reason: 'incident_acknowledged' });
  });

  it('429 maps retry_after into the retry of the notifier', async () => {
    const t = setup({ answer: { status: 429, body: { ok: false, error_code: 429, description: 'Too Many Requests: retry after 31', parameters: { retry_after: 31 } } } });
    expect(await t.sender.handle(row(toChannel), signal)).toEqual({ kind: 'retry', reason: 'telegram.rate_limited', retryAfterMs: 31_000 });
  });

  it('bot removed from a chat of the company: the X8 banner is marked and the message waits in the queue', async () => {
    const t = setup({ answer: { status: 403, body: { ok: false, error_code: 403, description: 'Forbidden: bot was kicked from the supergroup chat' } } });
    expect(await t.sender.handle(row(toChannel), signal)).toEqual({ kind: 'retry', reason: 'telegram.bot_removed', retryAfterMs: CHAT_REFUSED_RETRY_MS });
    expect(t.marks).toEqual([{ kind: 'mark', channelId: CHANNEL, problem: 'bot_removed' }]);
  });

  it('a person who blocked the bot: failed, no banner', async () => {
    const t = setup({ answer: { status: 403, body: { ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' } } });
    expect(await t.sender.handle(row(toContact), signal)).toEqual({ kind: 'failed', reason: 'telegram.bot_removed' });
    expect(t.marks).toEqual([]);
  });

  it('5xx retries, another 4xx fails', async () => {
    expect(await setup({ answer: { status: 502, body: {} } }).sender.handle(row(toChannel), signal)).toEqual({ kind: 'retry', reason: 'telegram.status_502' });
    expect(await setup({ answer: { status: 400, body: { ok: false, description: "Bad Request: can't parse entities" } } }).sender.handle(row(toChannel), signal)).toEqual({
      kind: 'failed',
      reason: 'telegram.status_400',
    });
  });

  it('an unverified contact gets nothing; no shared bot fails; a malformed chat id fails before any request', async () => {
    const unverified = setup({ contactVerified: false });
    expect(await unverified.sender.handle(row(toContact), signal)).toEqual({ kind: 'cancelled', reason: 'recipient_gone' });
    expect(unverified.calls).toEqual([]);
    const noBot = setup({ sharedBot: null });
    expect(await noBot.sender.handle(row(toContact), signal)).toEqual({ kind: 'failed', reason: 'telegram.no_shared_bot' });
    const malformed = setup({ config: { chat_id: '-100/../x' } });
    expect(await malformed.sender.handle(row(toChannel), signal)).toEqual({ kind: 'failed', reason: 'telegram.config_malformed' });
    expect(malformed.calls).toEqual([]);
  });

  it('T-372: the shared bot never writes to a chat that is not confirmed: failed before any request, nothing of the chat logged', async () => {
    const unconfirmed: Record<string, unknown>[] = [
      // never confirmed (a chat id a client typed, perhaps somebody else's group)
      { chat_id: CHAT },
      // confirmed for another chat: the stored chat id was changed past the API, or a forged proof
      { chat_id: CHAT, chat_proof: { confirmed: { chat_id: '-1009999999999', at: NOW } } },
      // only a pending code: nobody posted it yet
      { chat_id: CHAT, chat_proof: { pending: { hash: 'b'.repeat(64), expires_at: NOW + 600_000, attempts: 0 } } },
      // a proof of another form fails closed
      { chat_id: CHAT, chat_proof: { confirmed: { chat_id: Number(CHAT), at: NOW } } },
      { chat_id: CHAT, chat_proof: { confirmed: CHAT } },
      { chat_id: CHAT, chat_proof: 'confirmed' },
      // an @username is never a confirmed chat (the API confirms the numeric id of the update)
      { chat_id: '@dozor_ops', chat_proof: { confirmed: { chat_id: '@dozor_ops', at: NOW } } },
    ];
    for (const config of unconfirmed) {
      const t = setup({ config });
      expect(await t.sender.handle(row(toChannel), signal)).toEqual({ kind: 'failed', reason: 'telegram.chat_unconfirmed' });
      expect(t.calls).toEqual([]);
      expect(t.marks).toEqual([]);
      expect(JSON.stringify(t.logger.lines)).not.toContain(CHAT);
      expect(t.logger.events()).toEqual(['notifier.telegram_unusable']);
    }
    // a company bot needs no proof (its token is the company's, so it reaches only chats the company added it to)
    const own = setup({ config: { chat_id: CHAT, bot_token: { secret: 'telegram-bot-token' } } });
    expect(await own.sender.handle(row(toChannel), signal)).toEqual({ kind: 'sent' });
    expect(own.calls[0]?.url).toBe(`https://api.telegram.org/bot${COMPANY}/sendMessage`);
  });

  it('T-372: a confirmed chat of the shared bot and a linked personal contact are written by the shared bot', async () => {
    const t = setup();
    expect(await t.sender.handle(row(toChannel), signal)).toEqual({ kind: 'sent' });
    expect(await t.sender.handle(row(toContact), signal)).toEqual({ kind: 'sent' });
    expect(t.calls.map((call) => [call.url, call.body['chat_id']])).toEqual([
      [`https://api.telegram.org/bot${SHARED}/sendMessage`, CHAT],
      [`https://api.telegram.org/bot${SHARED}/sendMessage`, PERSON_CHAT],
    ]);
  });

  it('T-372: a migrated group is not followed: the confirmed chat is refused as chat_migrated (X8 banner), nothing is sent elsewhere', async () => {
    const migrated = { status: 400, body: { ok: false, error_code: 400, description: 'Bad Request: group chat was upgraded to a supergroup chat', parameters: { migrate_to_chat_id: -1005555555555 } } };
    const t = setup({ answer: migrated });
    expect(await t.sender.handle(row(toChannel), signal)).toEqual({ kind: 'retry', reason: 'telegram.chat_migrated', retryAfterMs: CHAT_REFUSED_RETRY_MS });
    expect(t.calls.map((call) => call.body['chat_id'])).toEqual([CHAT]);
    expect(t.marks).toEqual([{ kind: 'mark', channelId: CHANNEL, problem: 'chat_migrated' }]);
  });

  it('logs hold keys and codes only: no token, no chat id, no text', async () => {
    const t = setup({ answer: { status: 403, body: { ok: false, error_code: 403, description: 'Forbidden: bot was kicked from the group chat "Ops Ivan Petrov"' } } });
    await t.sender.handle(row(toChannel), signal);
    await t.sender.handle(row(toContact), signal);
    const logged = JSON.stringify(t.logger.lines);
    for (const secret of [SHARED, CHAT, PERSON_CHAT, 'Ivan', 'API down']) expect(logged).not.toContain(secret);
    expect(t.logger.events()).toContain('notifier.telegram_chat_refused');
  });
});

// ---- notices (T-340): the same chats, the built-in text of the notice, no keyboard ----

describe('TelegramSender notices', () => {
  const swap = oncallSwapPayload({ event: 'oncall.swap.requested', userId: USER, requestId: INCIDENT, scheduleId: ENV, fromUserId: FROM, toUserId: USER, startsAt: NOW + 3_600_000, endsAt: NOW + 7_200_000 });
  const digest = digestPayload({ date: '2026-12-05', slotAt: NOW, timezone: 'Europe/Moscow', sections: [], envs: [], moreEnvs: 0, sloWarnings: [], moreSloWarnings: 0, sloSkipped: 0, sloUnavailable: false });
  const noticeRow = (about: Notice['about'], target: Notice['target']): TakenRow => ({
    orgId: ORG,
    id: '78',
    kind: 'notify',
    attempts: 0,
    maxAttempts: 5,
    createdAtMs: NOW,
    dueAtMs: null,
    nowMs: NOW,
    message: { kind: 'notice', payload: { v: 1, source: 'notice', parent: '70', key: 'k', channel: 'telegram', about, target } },
  });

  it('sends a swap notice to the private chat of the person: escaped HTML, the subject in bold, in their language, no keyboard', async () => {
    const t = setup({ locale: 'en' });
    expect(await t.sender.handle(noticeRow(swap, toContact), signal)).toEqual({ kind: 'sent' });
    const body = t.calls[0]?.body ?? {};
    expect(body).toMatchObject({ chat_id: PERSON_CHAT, parse_mode: 'HTML' });
    expect(body).not.toHaveProperty('reply_markup');
    const text = String(body['text']);
    expect(text.split('\n')[0]).toBe('<b>Shift swap request from Anna &lt;b&gt;</b>');
    expect(text).toContain('Schedule: Backend &amp; Ops');
    expect(t.statements.some((s) => s.sql.includes('FROM incidents'))).toBe(false);
  });

  it('sends the digest to a chat of the company in Russian; a company bot is read with the common value of its secret', async () => {
    const t = setup({ config: { chat_id: CHAT, bot_token: { secret: 'telegram-bot-token' } } });
    expect(await t.sender.handle(noticeRow(digest, toChannel), signal)).toEqual({ kind: 'sent' });
    expect(t.calls[0]?.url).toBe(`https://api.telegram.org/bot${COMPANY}/sendMessage`);
    expect(String(t.calls[0]?.body['text'])).toMatch(/^<b>Дайджест Dozor за 05\.12\.2026<\/b>/);
    expect(t.statements.find((s) => s.sql.includes('FROM secrets'))?.values[2]).toBeNull();
    expect(t.marks).toEqual([{ kind: 'clear', channelId: CHANNEL }]);
  });

  it('a refusal is handled as for any message: a chat of the company waits, a private chat fails; a gone contact cancels', async () => {
    const refused = { status: 403, body: { ok: false, error_code: 403, description: 'Forbidden: bot was kicked from the supergroup chat' } };
    const chat = setup({ answer: refused });
    expect(await chat.sender.handle(noticeRow(digest, toChannel), signal)).toEqual({ kind: 'retry', reason: 'telegram.bot_removed', retryAfterMs: CHAT_REFUSED_RETRY_MS });
    const person = setup({ answer: { status: 403, body: { ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' } } });
    expect((await person.sender.handle(noticeRow(swap, toContact), signal)).kind).toBe('failed');
    const gone = setup({ contactVerified: false });
    expect(await gone.sender.handle(noticeRow(swap, toContact), signal)).toEqual({ kind: 'cancelled', reason: 'recipient_gone' });
    expect(gone.calls).toEqual([]);
    const noBot = setup({ sharedBot: null });
    expect(await noBot.sender.handle(noticeRow(swap, toContact), signal)).toEqual({ kind: 'failed', reason: 'telegram.no_shared_bot' });
  });
});
