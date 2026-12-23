// Telegram deliveries: one row, one chat (a channel of the company, optionally a forum topic, or the private chat of a person's
// verified contact), one sendMessage with the N5 keyboard «Беру» / «Открыть». The texts are read in the scope of the company, the
// message is sent after that transaction (no transaction waits for Telegram).
//
// Which bot sends (INTERIM Q-11, one shared Dozor bot or a bot per company is open; both stay possible):
//   a channel whose config names `bot_token: {secret: <name>}`  -> that company bot (an encrypted secret of the company, per environment)
//   any other channel, every personal contact                  -> the shared bot of the deployment (TELEGRAM_BOT_TOKEN), else failed
// A channel of the shared bot is written only when its chat is confirmed (T-372, owner answer to Q-114: a one-time code of the channel
// was posted in that chat, apps/api telegram chat-proof.ts); otherwise the delivery fails as `telegram.chat_unconfirmed` and Telegram is
// not called. A personal contact is a Telegram account the person linked themselves (T-302; the last account owns it, T-371).
//
// Outcomes (core applyAttempt turns them into the next state of the row):
//   200 ok                                      -> sent; a banner of the channel is cleared
//   429                                         -> retry after `retry_after` (Telegram's, the longer of it and the backoff)
//   5xx, network, timeout                       -> retry (at least once: a timeout after Telegram took the message may repeat it)
//   a chat of the company refuses (403 bot removed or blocked, no rights, chat or topic gone, chat migrated, bot token invalid)
//                                               -> the X8 banner is marked and the message WAITS in the queue (retry every
//                                                  CHAT_REFUSED_RETRY_MS) until the chat takes messages again or the 60 min expiry
//                                                  ends it (X8: «N алертов ждут в очереди и будут погашены через M мин»). INTERIM.
//   the private chat of a person refuses        -> failed (the person blocked the bot or never started it)
//   any other 4xx                               -> failed
//
// Notices (T-340: swap notices, digests, shift reminders, SLO burn alerts; source notice) go the same way to a person's private chat or
// a chat of the company, with the plain built-in text of notifier/oncall texts.ts (escaped, the subject in bold) and no keyboard. A
// company bot is read with the common value of its secret (a notice has no environment), a chat of the shared bot only when confirmed.
// Whether notices and the shared bot are used at all is the composition's (core/index.ts NOTICE_SENDERS, core/audience.ts
// SHARED_BOT_INTERIM_Q114 and worker.ts, which passes the shared token only when that value allows it). The sender is wired for
// deliveries since T-300 (worker.ts, NOTIFIER_TELEGRAM).
import { decrypt, DecryptError } from '@dozor/crypto/envelope';
import { signTelegramCallback } from '@dozor/crypto/hmac';
import type { Keyring } from '@dozor/crypto/keyring';
import type { Logger } from '../../logger.ts';
import type { DeliveryOutcome, MessageHandler, TakenRow } from '../core/consumer.ts';
import { loadChannel, loadContact, loadIncident, loadRoundPlace, loadTemplate, loadUserLocale } from '../core/load.ts';
import { SCOPE_TIMEOUT_MS } from '../core/params.ts';
import type { Delivery, MessageEvent, Notice, Target } from '../core/payload.ts';
import type { MessageFacts } from '../core/render.ts';
import type { Query, TenantRunner } from '../core/rows.ts';
import { callTelegram, chatProblemOf, type ChatProblem, type TelegramFetch, type TelegramResult, TELEGRAM_TIMEOUT_MS } from './api.ts';
import { CHAT_ID, type ChatAddress, keyboardOf, noticeHtml, sendMessageBody, telegramText, wantsAck } from './format.ts';
import { BOT_TOKEN, type TelegramSettings } from './settings.ts';
import type { ChatProblemStore } from './state.ts';
import { noticeTexts } from '../oncall/texts.ts';

/**
 * INTERIM (X8 says the alerts of a chat that refuses wait in the queue until they expire): a refused chat of the company is tried again
 * this often. With the 5 attempts and the 60 min expiry of the outbox a message waits the whole hour (attempts at 0, 15, 30, 45 min).
 */
export const CHAT_REFUSED_RETRY_MS = 15 * 60_000;

export interface TelegramOptions {
  readonly app: TenantRunner;
  readonly logger: Logger;
  readonly settings: TelegramSettings;
  /** Decrypts the token of a company bot (secret values) and signs the «Беру» buttons (keyring label dozor/v1/mac/telegram-callback, T-301). */
  readonly keyring: Keyring;
  /** globalThis.fetch in production; tests inject a fake Telegram. */
  readonly fetch: TelegramFetch;
  /** The X8 banner state (state.ts); worker.ts passes SQL_CHAT_PROBLEMS (migration 0004-05, T-300). null: a refusal is only logged. */
  readonly chatProblems: ChatProblemStore | null;
  readonly timeoutMs?: number;
}

/** A Delivery of the telegram channel (core/payload.ts DELIVERY_CHANNELS, T-300). */
type TelegramDelivery = Omit<Delivery, 'channel'> & { readonly channel: 'telegram' };

function asTelegram(delivery: Delivery): TelegramDelivery | null {
  const { channel } = delivery;
  return channel === 'telegram' ? { ...delivery, channel } : null;
}

type Bot = { readonly kind: 'shared' } | { readonly kind: 'company'; readonly token: string };

interface Prepared {
  readonly status: 'send';
  readonly token: string;
  readonly bot: Bot['kind'];
  readonly address: ChatAddress;
  /** The channel of the company (for the banner), or null for a personal contact. */
  readonly channelId: string | null;
  /** The person of a private chat, or null. */
  readonly userId: string | null;
  readonly text: string;
  readonly problems: readonly string[];
  readonly event: MessageEvent;
  readonly incidentId: string | null;
  readonly incidentStatus: string | null;
  /** users.locale of the person of a private chat (text and buttons, T-326); undefined for a chat of the company. */
  readonly locale: string | null | undefined;
}

type Preparation = Prepared | { readonly status: 'cancel'; readonly reason: string } | { readonly status: 'fail'; readonly reason: string };

/** The chat of a target and the bot that writes to it. */
interface Chat {
  readonly token: string;
  readonly bot: Bot['kind'];
  readonly address: ChatAddress;
  readonly channelId: string | null;
  readonly userId: string | null;
}

/** A notice ready to go: the chat and the HTML text. */
interface PreparedNotice extends Chat {
  readonly status: 'send';
  readonly text: string;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === 'object' && value !== null && !Array.isArray(value);
const USER_CHAT = /^[1-9][0-9]{0,19}$/;
const MAX_TOPIC = 2_147_483_647;

/** A chat id as the API confirms it (the numeric id of the Telegram update, apps/api telegram chat-proof.ts). */
const CONFIRMED_CHAT = /^-?[1-9][0-9]{0,19}$/;

/**
 * Whether the chat of a channel on the shared bot is confirmed (T-372, owner answer to Q-114): the API writes
 * `config.chat_proof.confirmed.chat_id` (the chat a one-time code of the channel was posted in, taken from Telegram's update) together
 * with `config.chat_id`; a change of the chat drops it. The shared bot writes only when the two are equal. Anything else (no proof, a
 * proof of another chat, a proof of another form) is not confirmed.
 */
export function sharedChatConfirmed(config: unknown, chatId: string): boolean {
  const proof = isRecord(config) ? config['chat_proof'] : undefined;
  const confirmed = isRecord(proof) ? proof['confirmed'] : undefined;
  const id = isRecord(confirmed) ? confirmed['chat_id'] : undefined;
  return typeof id === 'string' && CONFIRMED_CHAT.test(id) && id === chatId;
}

/**
 * The config of a telegram channel (contracts TelegramConfig), or the reason it cannot be used. `chatConfirmed`: the channel names a bot
 * of its own, or its chat is confirmed for the shared bot (sharedChatConfirmed); the shared bot never writes to an unconfirmed chat.
 */
export function channelAddress(config: unknown): { readonly address: ChatAddress; readonly botSecret: string | null; readonly chatConfirmed: boolean } | 'malformed' {
  if (!isRecord(config)) return 'malformed';
  const chatId = config['chat_id'];
  const topicId = config['topic_id'];
  const ref = config['bot_token'];
  if (typeof chatId !== 'string' || !CHAT_ID.test(chatId)) return 'malformed';
  if (topicId !== undefined && topicId !== null && !(typeof topicId === 'number' && Number.isSafeInteger(topicId) && topicId >= 1 && topicId <= MAX_TOPIC)) return 'malformed';
  let botSecret: string | null = null;
  if (ref !== undefined && ref !== null) {
    const name = isRecord(ref) ? ref['secret'] : undefined;
    if (typeof name !== 'string' || name.length === 0 || name.length > 200) return 'malformed';
    botSecret = name;
  }
  const chatConfirmed = botSecret !== null || sharedChatConfirmed(config, chatId);
  return { address: { chatId, topicId: typeof topicId === 'number' ? topicId : null }, botSecret, chatConfirmed };
}

export type BotTokenRead = { readonly status: 'ok'; readonly token: string } | { readonly status: 'unusable'; readonly reason: string };

/** The token of a company bot: the value of the secret for the environment (its own value, else the common one), checked before use. */
export async function readBotToken(query: Query, keyring: Keyring, orgId: string, name: string, envId: string | null): Promise<BotTokenRead> {
  const rows = await query(
    `SELECT s.id AS secret_id, v.env_id, v.value_enc FROM secrets s JOIN secret_values v ON v.org_id = s.org_id AND v.secret_id = s.id
      WHERE s.org_id = $1 AND s.name = $2 AND (v.env_id IS NULL OR v.env_id = $3::uuid)
      ORDER BY v.env_id IS NULL LIMIT 1`,
    [orgId, name, envId],
  );
  const row = rows[0];
  if (row === undefined) return { status: 'unusable', reason: 'telegram.bot_secret_missing' };
  const value = row['value_enc'];
  if (!(value instanceof Uint8Array)) return { status: 'unusable', reason: 'telegram.bot_secret_unreadable' };
  let token: string;
  try {
    const env = row['env_id'];
    token = decrypt(
      keyring,
      { purpose: 'secret-value', orgId, secretId: String(row['secret_id']), environmentId: typeof env === 'string' ? env : null },
      value,
    ).expose();
  } catch (error) {
    if (error instanceof DecryptError) return { status: 'unusable', reason: 'telegram.bot_secret_decrypt_failed' };
    throw error;
  }
  return BOT_TOKEN.test(token) ? { status: 'ok', token } : { status: 'unusable', reason: 'telegram.bot_secret_not_a_token' };
}

async function orgTimeZone(query: Query, orgId: string): Promise<string> {
  const rows = await query('SELECT timezone FROM orgs WHERE id = $1', [orgId]);
  const zone = rows[0]?.['timezone'];
  return typeof zone === 'string' ? zone : 'UTC';
}

/** What the message says, as the email sender reads it; the language of the recipient is added by the caller (T-326). */
async function factsOf(
  query: Query,
  orgId: string,
  delivery: TelegramDelivery,
): Promise<
  { readonly facts: Omit<MessageFacts, 'locale'>; readonly incidentId: string | null; readonly incidentStatus: string | null } | { readonly cancel: string }
> {
  const timeZone = await orgTimeZone(query, orgId);
  const { subject } = delivery;
  if (subject.type === 'incident') {
    const incident = await loadIncident(query, orgId, subject.incidentId);
    if (incident === null) return { cancel: 'incident_gone' };
    if (delivery.cancelOnAck && incident.status !== 'triggered') return { cancel: `incident_${incident.status}` };
    return {
      facts: {
        event: delivery.event,
        incidentNumber: Number.isSafeInteger(incident.number) ? incident.number : null,
        title: incident.title,
        severity: incident.severity,
        envName: incident.envName,
        serviceName: incident.serviceName,
        startedAtMs: incident.startedAtMs,
        // T-431: {{check.error}}, read with the incident
        checkError: incident.checkError,
        checkKind: incident.checkKind,
        timeZone,
      },
      incidentId: incident.id,
      incidentStatus: incident.status,
    };
  }
  const place = await loadRoundPlace(query, orgId, subject.checkId, subject.envId);
  return {
    facts: {
      event: 'round_invalid',
      incidentNumber: null,
      title: place.serviceName ?? '',
      severity: 'critical',
      envName: place.envName,
      serviceName: place.serviceName,
      startedAtMs: subject.roundAt,
      timeZone,
    },
    incidentId: null,
    incidentStatus: null,
  };
}

export class TelegramSender implements MessageHandler {
  readonly #o: TelegramOptions;

  constructor(options: TelegramOptions) {
    const timeoutMs = options.timeoutMs ?? TELEGRAM_TIMEOUT_MS;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > TELEGRAM_TIMEOUT_MS) {
      throw new RangeError(`timeoutMs must be between 1 and ${TELEGRAM_TIMEOUT_MS} ms`);
    }
    this.#o = options;
  }

  async handle(row: TakenRow, signal: AbortSignal): Promise<DeliveryOutcome> {
    const { message } = row;
    if (message.kind === 'notice' && message.payload.channel === 'telegram') return this.#notice(row, message.payload, signal);
    const delivery = message.kind === 'delivery' ? asTelegram(message.payload) : null;
    if (delivery === null) return { kind: 'failed', reason: 'not_a_telegram' };
    const where = { orgId: row.orgId, outboxId: row.id };
    const prepared = await this.#o.app.tenant(row.orgId, { timeoutMs: SCOPE_TIMEOUT_MS }, ({ query }) => this.#prepare(query, row.orgId, delivery));
    if (prepared.status === 'cancel') return { kind: 'cancelled', reason: prepared.reason };
    if (prepared.status === 'fail') {
      this.#o.logger.warn('notifier.telegram_unusable', { ...where, reason: prepared.reason });
      return { kind: 'failed', reason: prepared.reason };
    }
    if (prepared.problems.length > 0) this.#o.logger.warn('notifier.render_problems', { ...where, problems: prepared.problems });
    const ackData =
      prepared.incidentId !== null && wantsAck(prepared.event, prepared.incidentStatus)
        ? signTelegramCallback(
            this.#o.keyring,
            { kind: prepared.userId === null ? 'chat' : 'personal', orgId: row.orgId, incidentId: prepared.incidentId },
            prepared.userId,
          )
        : null;
    const keyboard = keyboardOf({
      event: prepared.event,
      incidentStatus: prepared.incidentStatus,
      incidentId: prepared.incidentId,
      ackData,
      openUrlBase: this.#o.settings.openUrlBase,
      locale: prepared.locale,
    });
    const body = sendMessageBody(prepared.address, prepared.text, keyboard);
    const result = await callTelegram(this.#o.fetch, prepared.token, 'sendMessage', body, signal, this.#o.timeoutMs ?? TELEGRAM_TIMEOUT_MS);
    return this.#outcome(row, prepared, result);
  }

  /** The chat of a target (a verified contact of a person, or an enabled telegram channel) and its bot; `envId` picks the bot secret's value. */
  async #chat(query: Query, orgId: string, target: Target, envId: string | null): Promise<Chat | Exclude<Preparation, Prepared>> {
    let address: ChatAddress;
    let bot: Bot = { kind: 'shared' };
    let channelId: string | null = null;
    let userId: string | null = null;
    if (target.type === 'contact') {
      const contact = await loadContact(query, target.userId, target.contactId);
      if (contact === null || contact.type !== 'telegram' || contact.verifiedAtMs === null) return { status: 'cancel', reason: 'recipient_gone' };
      if (!USER_CHAT.test(contact.value)) return { status: 'fail', reason: 'telegram.contact_malformed' };
      address = { chatId: contact.value, topicId: null };
      userId = target.userId;
    } else {
      const channel = await loadChannel(query, orgId, target.channelId);
      if (channel === null || !channel.enabled || channel.type !== 'telegram') return { status: 'cancel', reason: 'channel_gone' };
      const read = channelAddress(channel.config);
      if (read === 'malformed') return { status: 'fail', reason: 'telegram.config_malformed' };
      // T-372 (Q-114): the shared bot writes only to a chat in which a code of the channel was posted; read again at every send, so a
      // chat moved after the fan-out is never written to
      if (!read.chatConfirmed) return { status: 'fail', reason: 'telegram.chat_unconfirmed' };
      address = read.address;
      channelId = channel.id;
      if (read.botSecret !== null) {
        const token = await readBotToken(query, this.#o.keyring, orgId, read.botSecret, envId);
        if (token.status !== 'ok') return { status: 'fail', reason: token.reason };
        bot = { kind: 'company', token: token.token };
      }
    }
    const token = bot.kind === 'company' ? bot.token : this.#o.settings.sharedBotToken;
    if (token === null) return { status: 'fail', reason: 'telegram.no_shared_bot' };
    return { token, bot: bot.kind, address, channelId, userId };
  }

  async #notice(row: TakenRow, notice: Notice, signal: AbortSignal): Promise<DeliveryOutcome> {
    const where = { orgId: row.orgId, outboxId: row.id };
    const prepared = await this.#o.app.tenant(row.orgId, { timeoutMs: SCOPE_TIMEOUT_MS }, ({ query }) => this.#prepareNotice(query, row.orgId, notice));
    if (prepared.status === 'cancel') return { kind: 'cancelled', reason: prepared.reason };
    if (prepared.status === 'fail') {
      this.#o.logger.warn('notifier.telegram_unusable', { ...where, reason: prepared.reason });
      return { kind: 'failed', reason: prepared.reason };
    }
    const body = sendMessageBody(prepared.address, prepared.text, null);
    const result = await callTelegram(this.#o.fetch, prepared.token, 'sendMessage', body, signal, this.#o.timeoutMs ?? TELEGRAM_TIMEOUT_MS);
    return this.#outcome(row, prepared, result);
  }

  async #prepareNotice(query: Query, orgId: string, notice: Notice): Promise<PreparedNotice | Exclude<Preparation, Prepared>> {
    // a notice has no environment: a company bot is read with the common value of its secret
    const chat = await this.#chat(query, orgId, notice.target, null);
    if ('status' in chat) return chat;
    const texts = await noticeTexts(query, orgId, notice);
    if (texts.status === 'cancel') return texts;
    return { status: 'send', ...chat, text: noticeHtml(texts.subject, texts.body) };
  }

  async #prepare(query: Query, orgId: string, delivery: TelegramDelivery): Promise<Preparation> {
    const chat = await this.#chat(query, orgId, delivery.target, delivery.subject.envId);
    if ('status' in chat) return chat;
    const { token, address, channelId, userId } = chat;
    const facts = await factsOf(query, orgId, delivery);
    if ('cancel' in facts) return { status: 'cancel', reason: facts.cancel };
    // Only a person has a language; a company chat has none and stays Russian. Read once the delivery is known to go out (after the
    // acknowledgement check, T-326); it decides the text and the buttons.
    const locale = userId === null ? undefined : await loadUserLocale(query, orgId, userId);
    // the pages with a built-in text only never read a tenant template
    const builtInOnly = delivery.event === 'round_invalid' || delivery.event === 'escalation_invalid';
    const template = builtInOnly ? null : await loadTemplate(query, orgId, delivery.event, 'telegram');
    const { text, problems } = telegramText({ ...facts.facts, locale }, template);
    return {
      status: 'send',
      token,
      bot: chat.bot,
      address,
      channelId,
      userId,
      text,
      problems,
      event: delivery.event,
      incidentId: facts.incidentId,
      incidentStatus: facts.incidentStatus,
      locale,
    };
  }

  async #outcome(row: TakenRow, prepared: Pick<Chat, 'bot' | 'channelId'>, result: TelegramResult): Promise<DeliveryOutcome> {
    const where = { orgId: row.orgId, outboxId: row.id };
    if (result.kind === 'ok') {
      if (prepared.channelId !== null) await this.#state(row.orgId, prepared.channelId, null);
      return { kind: 'sent' };
    }
    if (result.kind === 'network') {
      if (result.reason === 'bad_token') return { kind: 'failed', reason: 'telegram.bad_token' };
      return { kind: 'retry', reason: `telegram.${result.reason}` };
    }
    const { status } = result;
    const retryAfterMs = result.retryAfterS === null ? undefined : result.retryAfterS * 1000;
    if (status === 429 || status >= 500) {
      const reason = status === 429 ? 'telegram.rate_limited' : `telegram.status_${status}`;
      return retryAfterMs === undefined ? { kind: 'retry', reason } : { kind: 'retry', reason, retryAfterMs };
    }
    const problem = chatProblemOf(result);
    if (problem === null) return { kind: 'failed', reason: `telegram.status_${status}` };
    const reason = `telegram.${problem}`;
    if (problem === 'bot_token_invalid' && prepared.bot === 'shared') {
      // the token of the deployment: every Telegram message fails until the operator fixes it
      this.#o.logger.error('notifier.telegram_shared_bot_refused', new Error('the shared bot token is refused'), where);
    }
    if (prepared.channelId !== null) {
      this.#o.logger.warn('notifier.telegram_chat_refused', { ...where, channelId: prepared.channelId, problem });
      await this.#state(row.orgId, prepared.channelId, problem);
      return { kind: 'retry', reason, retryAfterMs: CHAT_REFUSED_RETRY_MS };
    }
    this.#o.logger.warn('notifier.telegram_contact_refused', { ...where, problem });
    return problem === 'bot_token_invalid' ? { kind: 'retry', reason, retryAfterMs: CHAT_REFUSED_RETRY_MS } : { kind: 'failed', reason };
  }

  /** Marks (problem) or clears (null) the banner of a channel. A failure is logged and never changes the outcome of the delivery. */
  async #state(orgId: string, channelId: string, problem: ChatProblem | null): Promise<void> {
    const store = this.#o.chatProblems;
    if (store === null) return;
    try {
      await this.#o.app.tenant(orgId, { timeoutMs: SCOPE_TIMEOUT_MS }, ({ query }) =>
        problem === null ? store.clear(query, orgId, channelId) : store.mark(query, orgId, channelId, problem),
      );
    } catch (error) {
      this.#o.logger.error('notifier.telegram_state_failed', error, { orgId, channelId });
    }
  }
}
