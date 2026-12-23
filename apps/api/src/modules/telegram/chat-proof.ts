// The chat of a channel on the shared Dozor bot (T-372, owner answer to Q-114 of 2026-12-20). README.md here, "The chat of a channel on
// the shared bot". Nothing proves that a chat id typed into a channel belongs to the company: without a proof company A could make the
// shared bot post its texts into the group of company B, or into the private chat of anybody who once started the bot. So the shared
// bot writes only to a chat in which a one-time code of the channel was posted:
//  1. POST /api/v1/telegram/chat-proofs {channel_id} (an admin of the company, a telegram channel without a bot of its own): a code of
//     60 characters, base64url of 45 bytes = format 0x21, the company id, the channel id, 12 random bytes. Only its SHA-256 (with a domain)
//     is stored, in the config of the channel (`chat_proof.pending`: hash, expiry, attempts), next to the chat confirmed before, which
//     keeps working until another chat is confirmed. A newer code replaces an older one.
//  2. Somebody in the chat posts `/start@<bot> <code>` (the `?startgroup=<code>` link of Telegram adds the bot to a group and posts it).
//     Telegram sends that update to /api/v1/telegram/webhook/shared (secret header checked before the pipeline, secret.ts).
//  3. Before the database: the code must have the form, after `/start` or `/start@<TELEGRAM_BOT_USERNAME>` (link.ts startPayload; a
//     command for another bot is not ours); the chat must be a group, a supergroup or a channel (CHAT_PROOF_CHAT_TYPES); a private chat
//     is told to use a group and uses nothing up; a post of a bot and a forwarded post (also the automatic forward of a linked channel
//     into its discussion group) are refused: the code must be posted in the chat it confirms.
//  4. In the tenant scope of the company the code names: the company FOR KEY SHARE (the audit row references it), the channel FOR NO KEY
//     UPDATE (two updates of one code run one after the other). The hash must equal the pending one (constant time), before its expiry
//     (refused exactly at it, by the clock of the API). A code that is not the pending one counts an attempt; at CHAT_PROOF_MAX_ATTEMPTS
//     the pending code is voided (somebody is guessing). The code works once: the pending proof is removed when it is used.
//  5. The chat id is the id of the chat of THIS update (Telegram's, never a client's): it becomes `config.chat_id` and
//     `chat_proof.confirmed.chat_id`. The worker writes with the shared bot only when the two are equal (apps/worker notifier/telegram
//     sender.ts channelAddress), so a PATCH that moves the chat (channels.controller.ts, carryChatProof) needs a new code. The title
//     (chatTitle, cleaned) and the type of the chat are kept with it and listed (telegram.chatProof.list), so an admin sees which chat a
//     code confirmed: whoever holds a code can move the channel to their own chat. A confirmation in another chat drops `topic_id`
//     (a topic of the old chat).
//  6. Audit (source telegram, actor system: whoever posted is a Telegram account, not necessarily a member): a confirmation, and each
//     refused attempt of a pending code. Never the chat id, the code or the text. Nothing is logged.
// A migrated group (Telegram moves a group to a new supergroup id, `migrate_to_chat_id`) is NOT followed: the confirmed id is the old
// chat, the worker's message to it is refused as `chat_migrated` (X8 banner) and the chat has to be confirmed again with a new code.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { Secret } from '@dozor/crypto/redact';
import { AuditRecorder } from '../../app/audit.ts';
import { FoundationError, type PublicScopes } from '../../app/index.ts';
import { clearTelegramProblemOnChange } from '../alerting/channels-store.ts';
import { startPayload } from './link.ts';

/** INTERIM (like the link of an account, T-302): how long a code works. */
export const CHAT_PROOF_TTL_MS = 10 * 60_000;
/** INTERIM: wrong codes for one pending code before it is voided. */
export const CHAT_PROOF_MAX_ATTEMPTS = 5;
/**
 * INTERIM: the chats a channel of the shared bot may write to. A private chat is left out: a person's own chat is their Telegram contact
 * (linked from the profile, T-302), a company channel is a team chat.
 */
export const CHAT_PROOF_CHAT_TYPES: readonly string[] = Object.freeze(['group', 'supergroup', 'channel']);

/** The config member the server owns (the contract of a channel's config refuses it in a request, so no client writes it). */
export const CHAT_PROOF_KEY = 'chat_proof';

export const CHAT_PROOF_ISSUED = 'telegram.chatProof.issue';
export const CHAT_PROOF_CONFIRMED = 'telegram.chatProof.confirm';
export const CHAT_PROOF_REFUSED = 'telegram.chatProof.refuse';

const FORMAT = 0x21;
const ID_BYTES = 16;
const SECRET_BYTES = 12;
const CODE_BYTES = 1 + ID_BYTES + ID_BYTES + SECRET_BYTES;
export const CHAT_PROOF_CODE_LENGTH = 60;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const DOMAIN = Buffer.from('dozor/telegram-chat-proof/v1\0');
const HASH = /^[0-9a-f]{64}$/;
/** A chat id as the worker sends to it (notifier/telegram format.ts CHAT_ID, the numeric form). */
const CHAT_ID = /^-?[1-9][0-9]{0,19}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === 'object' && value !== null && !Array.isArray(value);
/** A stored config as an object, or null. */
export const configRecord = (value: unknown): Readonly<Record<string, unknown>> | null => (isRecord(value) ? value : null);

function uuidBytes(id: string): Buffer {
  const lower = id.toLowerCase();
  if (!UUID.test(lower)) throw new FoundationError('a chat proof names a company and a channel by their uuid');
  return Buffer.from(lower.replaceAll('-', ''), 'hex');
}

function uuidText(bytes: Buffer): string {
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const hashOf = (code: Buffer): string => createHash('sha256').update(DOMAIN).update(code).digest('hex');

export interface IssuedChatProof {
  /** The code: a bearer credential until it is used or expires, never logged, audited or stored. */
  readonly code: Secret<string>;
  readonly pending: PendingProof;
}

export function issueChatProof(orgId: string, channelId: string, nowMs: number, random: (size: number) => Buffer = randomBytes): IssuedChatProof {
  if (!Number.isSafeInteger(nowMs) || nowMs <= 0) throw new FoundationError('a chat proof needs the time');
  const secret = random(SECRET_BYTES);
  if (secret.length !== SECRET_BYTES) throw new FoundationError('a chat proof needs 12 random bytes');
  const bytes = Buffer.concat([Buffer.from([FORMAT]), uuidBytes(orgId), uuidBytes(channelId), secret]);
  return { code: new Secret(bytes.toString('base64url')), pending: { hash: hashOf(bytes), expiresAtMs: nowMs + CHAT_PROOF_TTL_MS, attempts: 0 } };
}

export interface DecodedChatProof {
  readonly orgId: string;
  readonly channelId: string;
  readonly hash: string;
}

/** The company and channel a code names, and its hash; null for anything that is not a code of this form (a link code, any text). */
export function decodeChatProof(payload: string): DecodedChatProof | null {
  if (payload.length !== CHAT_PROOF_CODE_LENGTH || !BASE64URL.test(payload)) return null;
  const bytes = Buffer.from(payload, 'base64url');
  // one spelling per code: the last character carries bits that the decoder drops
  if (bytes.length !== CODE_BYTES || bytes[0] !== FORMAT || bytes.toString('base64url') !== payload) return null;
  return { orgId: uuidText(bytes.subarray(1, 1 + ID_BYTES)), channelId: uuidText(bytes.subarray(1 + ID_BYTES, 1 + 2 * ID_BYTES)), hash: hashOf(bytes) };
}

export interface PendingProof {
  readonly hash: string;
  readonly expiresAtMs: number;
  readonly attempts: number;
}

export interface ConfirmedChat {
  readonly chatId: string;
  readonly atMs: number;
  /**
   * The title of the chat at the confirmation (chatTitle: cut, no control or format characters), so that an admin sees WHICH chat a code
   * confirmed (T-372 security review: a leaked code moves the channel to the chat of whoever posts it). Null when Telegram sent none.
   */
  readonly title: string | null;
  /** `group`, `supergroup` or `channel` (CHAT_PROOF_CHAT_TYPES); null when the stored value is not one of them. */
  readonly type: string | null;
}

/** The longest chat title kept (code points); the contract bounds it at 128 UTF-16 units. */
export const MAX_CHAT_TITLE = 64;
/** Control, format (bidi overrides and isolates, zero-width), surrogate, private-use and line/paragraph separator characters. */
const UNSHOWN = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Zl}\p{Zp}]/gu;

/**
 * A chat title as Dozor shows it: the characters above removed, runs of white space made one space, at most MAX_CHAT_TITLE code points
 * (a longer one cut with `…`); null for a value that is not a string or nothing is left of. Telegram's title is chosen by whoever owns
 * the chat, so it is never trusted to be plain text.
 */
export function chatTitle(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  // Telegram's titles have at most 128 characters: the bound only caps the work on a stored value of another origin
  // white space first (a line break or a tab still parts two words), then the unshown characters
  const clean = raw.slice(0, 1024).replace(/\s+/gu, ' ').replace(UNSHOWN, '').replace(/ {2,}/gu, ' ').trim();
  if (clean === '') return null;
  const points = Array.from(clean);
  return points.length <= MAX_CHAT_TITLE ? clean : `${points.slice(0, MAX_CHAT_TITLE - 1).join('').trimEnd()}…`;
}

export interface ChatProofRecord {
  readonly pending: PendingProof | null;
  readonly confirmed: ConfirmedChat | null;
}

const positive = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

/** The proof of a stored config; a part that is not of the stored form counts as absent (fails closed: no confirmed chat). */
export function readChatProof(config: unknown): ChatProofRecord {
  const proof = isRecord(config) ? config[CHAT_PROOF_KEY] : undefined;
  if (!isRecord(proof)) return { pending: null, confirmed: null };
  const p = proof['pending'];
  const c = proof['confirmed'];
  const attempts = isRecord(p) ? p['attempts'] : undefined;
  const pending =
    isRecord(p) &&
    typeof p['hash'] === 'string' &&
    HASH.test(p['hash']) &&
    positive(p['expires_at']) &&
    typeof attempts === 'number' &&
    Number.isSafeInteger(attempts) &&
    attempts >= 0 &&
    attempts < CHAT_PROOF_MAX_ATTEMPTS
      ? { hash: p['hash'], expiresAtMs: p['expires_at'], attempts }
      : null;
  const type = isRecord(c) ? c['type'] : undefined;
  const confirmed =
    isRecord(c) && typeof c['chat_id'] === 'string' && CHAT_ID.test(c['chat_id']) && positive(c['at'])
      ? { chatId: c['chat_id'], atMs: c['at'], title: chatTitle(c['title']), type: typeof type === 'string' && CHAT_PROOF_CHAT_TYPES.includes(type) ? type : null }
      : null;
  return { pending, confirmed };
}

/** The config as answered: the proof is the server's (a hash) and never leaves it. */
export function withoutChatProof(config: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(config).filter(([key]) => key !== CHAT_PROOF_KEY));
}

/** The config with this proof (no `chat_proof` member when both parts are absent). */
export function withChatProof(config: Readonly<Record<string, unknown>>, proof: ChatProofRecord): Record<string, unknown> {
  const rest = withoutChatProof(config);
  if (proof.pending === null && proof.confirmed === null) return rest;
  return {
    ...rest,
    [CHAT_PROOF_KEY]: {
      ...(proof.pending === null ? {} : { pending: { hash: proof.pending.hash, expires_at: proof.pending.expiresAtMs, attempts: proof.pending.attempts } }),
      ...(proof.confirmed === null
        ? {}
        : { confirmed: { chat_id: proof.confirmed.chatId, at: proof.confirmed.atMs, title: proof.confirmed.title, type: proof.confirmed.type } }),
    },
  };
}

/** A channel with a bot of its own (`bot_token: {secret}`) never uses the shared bot and needs no proof. */
export function hasOwnBot(config: unknown): boolean {
  const ref = isRecord(config) ? config['bot_token'] : undefined;
  return ref !== undefined && ref !== null;
}

/** Whether the stored chat of a channel on the shared bot is the confirmed one (the worker's rule, sender.ts channelAddress). */
export function chatConfirmed(config: unknown): boolean {
  const confirmed = readChatProof(config).confirmed;
  return confirmed !== null && isRecord(config) && config['chat_id'] === confirmed.chatId;
}

/**
 * The config of a channel change (PATCH with a config, which replaces the config whole): the proof of the stored config is carried over
 * for a channel that stays on the shared bot. The pending code stays; the confirmed chat only while the chat id is the same, so moving
 * the chat needs a new code. A channel that gets a bot of its own keeps no proof.
 */
export function carryChatProof(before: unknown, after: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const proof = readChatProof(before);
  if (hasOwnBot(after)) return withChatProof(after, { pending: null, confirmed: null });
  const confirmed = proof.confirmed !== null && after['chat_id'] === proof.confirmed.chatId ? proof.confirmed : null;
  return withChatProof(after, { pending: proof.pending, confirmed });
}

/** The item of telegram.chatProof.list for a channel on the shared bot. */
export function chatProofState(channelId: string, config: unknown, nowMs: number): Record<string, unknown> {
  const proof = readChatProof(config);
  const confirmed = chatConfirmed(config);
  const usable = proof.pending !== null && nowMs < proof.pending.expiresAtMs ? proof.pending : null;
  const shown = confirmed ? proof.confirmed : null;
  return {
    channel_id: channelId,
    confirmed,
    confirmed_at: shown === null ? null : new Date(shown.atMs).toISOString(),
    // which chat the code confirmed: a chat the admin does not know means a leaked code (issue a new one in the right chat)
    chat_title: shown?.title ?? null,
    chat_type: shown?.type ?? null,
    code_expires_at: usable === null ? null : new Date(usable.expiresAtMs).toISOString(),
  };
}

// ---- the webhook: the code posted in a chat ----

export interface ChatMessage {
  /** `shared` or a channel id (secret.ts botOf). */
  readonly bot: string;
  readonly text: string | undefined;
  readonly fromBot: boolean;
  readonly chatId: number;
  readonly chatType: string;
  /** Telegram's title of the chat (any string, chatTitle cleans it); undefined when the update has none. */
  readonly chatTitle: string | undefined;
  /** A forwarded post (forward_origin, forward_from*, forward_date, forward_sender_name) or an automatic forward of a linked channel. */
  readonly forwarded: boolean;
}

export interface ChatProofDeps {
  /** The request-owned scopes of the webhook; only the tenant scope of the company of the code is opened. */
  readonly scopes: Pick<PublicScopes, 'tenant'>;
  readonly now: Date;
  /** TELEGRAM_BOT_USERNAME: `/start@<name>` is read only for this bot (startPayload). */
  readonly botUsername: string | null;
}

/**
 * `ignored`: not a code of a channel (the link of an account may still read it); `private`: a code in a private chat (answered, nothing
 * used); `refused`: a code that confirms nothing (no answer: the chat learns nothing about the channel); `expired`: the pending code of
 * the channel, too late (answered); `confirmed`: the chat is now the channel's (answered with the company's name).
 */
export type ChatProofAnswer = { readonly result: 'private' } | { readonly result: 'expired' } | { readonly result: 'confirmed'; readonly company: string };
export type ChatProofOutcome = ChatProofAnswer | { readonly result: 'ignored' } | { readonly result: 'refused' };

/** The longest company name the answer shows (code points); the answer stays within the 200 characters of the contract. */
const MAX_SHOWN_NAME = 60;

function shownName(name: string): string {
  const points = Array.from(name);
  return points.length <= MAX_SHOWN_NAME ? name : `${points.slice(0, MAX_SHOWN_NAME - 1).join('')}…`;
}

export async function confirmChat(deps: ChatProofDeps, message: ChatMessage, sharedBot: string): Promise<ChatProofOutcome> {
  if (message.bot !== sharedBot) return { result: 'ignored' };
  const payload = startPayload(message.text, deps.botUsername);
  const decoded = payload === null ? null : decodeChatProof(payload);
  if (decoded === null) return { result: 'ignored' };
  // a forwarded post was written in another chat: it proves nothing about this one (and a linked channel's post is auto-forwarded into
  // its discussion group); refused before the database, so it uses up no attempt of the code
  if (message.fromBot || message.forwarded) return { result: 'refused' };
  if (message.chatType === 'private') return { result: 'private' };
  if (!CHAT_PROOF_CHAT_TYPES.includes(message.chatType) || !Number.isSafeInteger(message.chatId) || message.chatId === 0) return { result: 'refused' };
  const nowMs = deps.now.getTime();
  const chatId = String(message.chatId);
  const { orgId, channelId } = decoded;
  return deps.scopes.tenant(orgId, {}, async (scope): Promise<ChatProofOutcome> => {
    const { query } = scope;
    const [org] = await query('SELECT name FROM orgs WHERE id = $1 FOR KEY SHARE', [orgId]);
    if (org === undefined) return { result: 'refused' };
    const [row] = await query(
      `SELECT enabled, config FROM notification_channels WHERE org_id = $1 AND id = $2 AND type = 'telegram' FOR NO KEY UPDATE`,
      [orgId, channelId],
    );
    const config: unknown = row?.['config'];
    if (row === undefined || !isRecord(config) || hasOwnBot(config)) return { result: 'refused' };
    const proof = readChatProof(config);
    const pending = proof.pending;
    if (pending === null) return { result: 'refused' };
    const matches = timingSafeEqual(Buffer.from(pending.hash, 'hex'), Buffer.from(decoded.hash, 'hex'));
    // an expired pending code is left as it is (the next issue replaces it): nothing is written for it
    if (nowMs >= pending.expiresAtMs) return { result: matches ? 'expired' : 'refused' };
    const audit = new AuditRecorder(CHAT_PROOF_CONFIRMED, { type: 'system', id: null, source: 'telegram' }, null);
    const write = async (next: Record<string, unknown>): Promise<void> => {
      const updated = await query('UPDATE notification_channels SET config = $3::jsonb WHERE org_id = $1 AND id = $2 RETURNING id', [orgId, channelId, JSON.stringify(next)]);
      if (updated.length !== 1) throw new FoundationError('a locked channel was not updated');
    };
    if (!matches) {
      const attempts = pending.attempts + 1;
      const voided = attempts >= CHAT_PROOF_MAX_ATTEMPTS;
      await write(withChatProof(config, { pending: voided ? null : { ...pending, attempts }, confirmed: proof.confirmed }));
      await audit.recordIn(scope, { action: CHAT_PROOF_REFUSED, objectType: 'notification_channel', objectId: channelId, after: { attempts, voided } });
      return { result: 'refused' };
    }
    const changed = config['chat_id'] !== chatId;
    // a forum topic is a topic of the old chat: kept, the new chat would refuse every message ("message thread not found")
    const topicCleared = changed && config['topic_id'] !== undefined && config['topic_id'] !== null;
    const kept = changed ? Object.fromEntries(Object.entries(config).filter(([key]) => key !== 'topic_id')) : config;
    const confirmed: ConfirmedChat = { chatId, atMs: nowMs, title: chatTitle(message.chatTitle), type: message.chatType };
    const next = withChatProof({ ...kept, chat_id: chatId }, { pending: null, confirmed });
    await write(next);
    // the X8 banner of the old chat is stale once the chat moved (T-363)
    await clearTelegramProblemOnChange(scope, { type: 'telegram', config }, { id: channelId, type: 'telegram', enabled: row['enabled'] === true, config: next });
    await audit.recordIn(scope, {
      action: CHAT_PROOF_CONFIRMED,
      objectType: 'notification_channel',
      objectId: channelId,
      after: { confirmed: true, chat_changed: changed, chat_type: message.chatType, ...(topicCleared ? { topic_cleared: true } : {}) },
    });
    const name = org['name'];
    return { result: 'confirmed', company: typeof name === 'string' ? shownName(name) : '' };
  });
}

type Language = 'ru' | 'en';

const TEXTS: Readonly<Record<Language, Readonly<Record<ChatProofAnswer['result'], (company: string) => string>>>> = {
  ru: {
    confirmed: (company) => `Dozor: этот чат подключён к уведомлениям компании «${company}»`,
    expired: () => 'Код подтверждения устарел. Получите новый в настройках канала Dozor',
    private: () => 'Этот код подтверждает групповой чат или канал: добавьте бота туда и отправьте код там',
  },
  en: {
    confirmed: (company) => `Dozor: this chat now receives the notifications of «${company}»`,
    expired: () => 'This confirmation code has expired. Get a new one in the channel settings in Dozor',
    private: () => 'This code confirms a group or a channel: add the bot there and send the code there',
  },
};

/** The answer in the chat (sendMessage of the webhook answer), Russian first, English for an English Telegram. */
export function chatProofText(outcome: ChatProofAnswer, languageCode: string | undefined): string {
  const language: Language = languageCode?.toLowerCase().startsWith('en') === true ? 'en' : 'ru';
  return TEXTS[language][outcome.result]('company' in outcome ? outcome.company : '');
}
