// Status page subscriptions by Telegram (T-381, BUSINESS_LOGIC 7, orchestrator decision: the private chat with the shared bot only).
//
//  1. `POST /{page}/subscribe {type: telegram}` writes a PENDING subscriber (value `pending:<id>`, the chosen components, no confirmed_at)
//     and answers `confirm_url` = `https://t.me/<TELEGRAM_BOT_USERNAME>?start=<code>`. The code: 60 characters of base64url of 45 bytes:
//     format 0x41, the company id, the pending subscriber's id, 12 random bytes. Only sha256(HASH_DOMAIN || bytes) is stored, in
//     `subscribers.confirm_hash` with `confirm_issued_at` (no migration). It expires after TELEGRAM_CONFIRM_TTL_SECONDS (INTERIM).
//  2. The person presses «Start»: Telegram posts `/start <code>` to /api/v1/telegram/webhook/shared; the webhook controller of the
//     telegram module hands every update to `confirm` below BEFORE the account link (which would answer an unknown code as invalid).
//     A code of another form is `ignored` (the chat proof and the account link read it). Ours is taken only from a private chat of a
//     person (chat id = sender id, not a bot, not forwarded); anywhere else it is `refused` and nothing is answered or used.
//  3. Per chat (a hash of the id, in memory, SUBSCRIBE_LIMITS.telegramChat) before the database. Then in the tenant scope of the
//     company of the code: company KEY SHARE, the pending row's hash compared (constant time) before any lock, the page NO KEY UPDATE
//     (the lock order of subscribe and confirm), the pending row FOR UPDATE (it is deleted) and its hash again, the expiry, the cap
//     (SUBSCRIBERS_PER_PAGE: a confirmed, not stopped telegram subscriber holds a place like an email one), then the chat's own row
//     (org, page, 'telegram', chat id) is confirmed with the pending choice of components (inserted, or updated: a stopped row is
//     subscribed again, a subscribed one takes the newer choice) and the pending row is deleted: the code works once.
//  4. The answer is one sendMessage into that private chat (at most 200 characters, the contract of the webhook answer). Updates carry
//     the unsubscribe link (the worker, notifier/status); the bot never learns more than the chat id. Not audited, like every public
//     subscription (subscribers are not members of the company); nothing is logged; the code and the chat id never are.
import { createHash, randomBytes } from 'node:crypto';
import { Secret } from '@dozor/crypto/redact';
import { uuidv7 } from '@dozor/database/client';
import { FoundationError, type PublicScopes } from '../../app/index.ts';
import type { RateLimiter } from '../../app/rate-limit.ts';
import { startPayload } from '../telegram/link.ts';
import { hashListed } from './links.ts';
import { placesHeld } from './places.ts';
import { dateOrNull, str } from './rows.ts';

const FORMAT = 0x41;
const ID_BYTES = 16;
const SECRET_BYTES = 12;
const CODE_BYTES = 1 + ID_BYTES + ID_BYTES + SECRET_BYTES;
export const TELEGRAM_CODE_LENGTH = 60;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const HASH_DOMAIN = Buffer.from('dozor/status-telegram-code/v1\0');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** INTERIM (owner question, like CHAT_PROOF_TTL_MS of T-372): the link to the bot confirms this long. */
export const TELEGRAM_CONFIRM_TTL_SECONDS = 600;

/** The value of a pending telegram subscriber: unique per row (subscribers_value_key), never a chat id (a chat id is digits only). */
export const pendingValue = (subscriberId: string): string => `pending:${subscriberId}`;

function uuidBytes(id: string): Buffer {
  const lower = id.toLowerCase();
  if (!UUID.test(lower)) throw new FoundationError('a telegram subscription code names a company and a subscriber by their uuid');
  return Buffer.from(lower.replaceAll('-', ''), 'hex');
}

function uuidText(bytes: Buffer): string {
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const hashOf = (bytes: Buffer): Buffer => createHash('sha256').update(HASH_DOMAIN).update(bytes).digest();

export interface IssuedTelegramCode {
  /** A bearer credential until used or expired: only in the answer, never logged or stored. */
  readonly code: Secret<string>;
  /** The only thing stored (subscribers.confirm_hash). */
  readonly hash: Buffer;
}

export function issueTelegramCode(orgId: string, subscriberId: string, random: (size: number) => Buffer = randomBytes): IssuedTelegramCode {
  const secret = random(SECRET_BYTES);
  if (secret.length !== SECRET_BYTES) throw new FoundationError('a telegram subscription code needs 12 random bytes');
  const bytes = Buffer.concat([Buffer.from([FORMAT]), uuidBytes(orgId), uuidBytes(subscriberId), secret]);
  return { code: new Secret(bytes.toString('base64url')), hash: hashOf(bytes) };
}

export interface DecodedTelegramCode {
  readonly orgId: string;
  readonly subscriberId: string;
  readonly hash: Buffer;
}

/** The company and pending subscriber a code names, and its hash; null for anything else (a chat proof, an account link, any text). */
export function decodeTelegramCode(payload: string): DecodedTelegramCode | null {
  if (payload.length !== TELEGRAM_CODE_LENGTH || !BASE64URL.test(payload)) return null;
  const bytes = Buffer.from(payload, 'base64url');
  // one spelling per code: the last character carries bits that the decoder drops
  if (bytes.length !== CODE_BYTES || bytes[0] !== FORMAT || bytes.toString('base64url') !== payload) return null;
  return { orgId: uuidText(bytes.subarray(1, 1 + ID_BYTES)), subscriberId: uuidText(bytes.subarray(1 + ID_BYTES, 1 + 2 * ID_BYTES)), hash: hashOf(bytes) };
}

/** What the webhook controller hands over of a `message` (a channel post is never ours). */
export interface StartMessage {
  /** The update came on the path of the shared bot (`/webhook/shared`). */
  readonly sharedBot: boolean;
  readonly text: string | undefined;
  readonly fromId: number | null;
  readonly fromBot: boolean;
  readonly chatId: number;
  readonly chatType: string;
  /** Any forward field, or an automatic forward. */
  readonly forwarded: boolean;
}

export interface StartDeps {
  readonly scopes: Pick<PublicScopes, 'tenant'>;
  readonly now: Date;
  /** TELEGRAM_BOT_USERNAME: `/start@<name>` is read only for this bot (startPayload). */
  readonly botUsername: string | null;
}

/**
 * `ignored`: not our code (the other readers of /start go on); `refused`: our code where it confirms nothing (no answer); the rest is
 * answered in the chat: `subscribed` / `updated` with the page name, `invalid` (unknown, used, superseded or gone), `expired`, `full`
 * (the page holds SUBSCRIBERS_PER_PAGE), `limited` (too many codes from this chat), `unavailable` (subscriptions off on the page),
 * `changed` (every component chosen in the request was removed from the page meanwhile; the request is not widened to the whole page).
 */
export type StartAnswer =
  | { readonly result: 'subscribed' | 'updated'; readonly page: string }
  | { readonly result: 'invalid' | 'expired' | 'full' | 'limited' | 'unavailable' | 'changed' };
export type StartOutcome = StartAnswer | { readonly result: 'ignored' } | { readonly result: 'refused' };

/** Injection token of the StatusTelegram of the process (provided and exported by the global public module). */
export const STATUS_TELEGRAM = Symbol('dozor.public.status-telegram');

const PRIVATE_CHAT = /^[1-9][0-9]{0,19}$/;
const chatKey = (chatId: string): string => createHash('sha256').update(`dozor/status/subscribe-telegram\n${chatId}`).digest('base64url');

/** The Telegram side of status subscriptions, one per process (the public module provides it to the telegram module). */
export class StatusTelegram {
  constructor(
    /** SUBSCRIBERS_PER_PAGE (checked by subscriberCap). */
    private readonly cap: number,
    /** Codes used per chat (SUBSCRIBE_LIMITS.telegramChat). */
    private readonly chats: RateLimiter,
  ) {}

  async confirm(deps: StartDeps, message: StartMessage): Promise<StartOutcome> {
    if (!message.sharedBot) return { result: 'ignored' };
    const payload = startPayload(message.text, deps.botUsername);
    const decoded = payload === null ? null : decodeTelegramCode(payload);
    if (decoded === null) return { result: 'ignored' };
    // v1: the private chat of a person only (orchestrator decision); a group, a bot or a forwarded post is never subscribed
    const chatId = String(message.chatId);
    if (message.chatType !== 'private' || message.fromBot || message.forwarded || message.fromId !== message.chatId || !PRIVATE_CHAT.test(chatId)) {
      return { result: 'refused' };
    }
    if (this.chats.hit(chatKey(chatId), deps.now.getTime()) !== null) return { result: 'limited' };
    return deps.scopes.tenant(decoded.orgId, {}, async (tenant): Promise<StartAnswer> => {
      const { query, orgId } = tenant;
      const [seen] = await query("SELECT page_id, confirm_hash FROM subscribers WHERE org_id = $1 AND id = $2 AND type = 'telegram'", [orgId, decoded.subscriberId]);
      // checked before anything is locked: a code that is not the pending one locks nothing
      if (seen === undefined || !hashListed(decoded.hash, [seen['confirm_hash']])) return { result: 'invalid' };
      const pageId = str(seen, 'page_id');
      // the company row is named by the insert (backend.md): KEY SHARE first; then the page, the order of subscribe and confirm
      const [org] = await query('SELECT id FROM orgs WHERE id = $1 FOR KEY SHARE', [orgId]);
      if (org === undefined) return { result: 'invalid' };
      const [page] = await query('SELECT name, options FROM status_pages WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE', [orgId, pageId]);
      if (page === undefined) return { result: 'invalid' };
      const [pending] = await query(
        `SELECT component_ids, confirm_hash, confirm_issued_at FROM subscribers WHERE org_id = $1 AND id = $2 AND page_id = $3 AND type = 'telegram' AND confirmed_at IS NULL
          FOR UPDATE`,
        [orgId, decoded.subscriberId, pageId],
      );
      // used meanwhile (deleted) or replaced: the hash under the lock decides
      if (pending === undefined || !hashListed(decoded.hash, [pending['confirm_hash']])) return { result: 'invalid' };
      const issued = dateOrNull(pending, 'confirm_issued_at');
      if (issued === null) return { result: 'invalid' };
      if (deps.now.getTime() - issued.getTime() >= TELEGRAM_CONFIRM_TTL_SECONDS * 1000) return { result: 'expired' };
      const options: unknown = page['options'];
      if (typeof options === 'object' && options !== null && Reflect.get(options, 'subscriptions') === false) return { result: 'unavailable' };
      // Review I-4: a component chosen in the request may have been removed within the code's lifetime. Only those still on the page
      // are kept (locked KEY SHARE like the trigger subscribers_refs does, so none goes before the write); otherwise the insert would
      // fail with foreign_key_violation, the webhook would answer 5xx and Telegram would send the update again and again.
      const chosen = uuidList(pending['component_ids']);
      let components: string[] = [];
      if (chosen.length > 0) {
        const still = await query('SELECT id FROM status_components WHERE org_id = $1 AND page_id = $2 AND id = ANY($3::uuid[]) FOR KEY SHARE', [orgId, pageId, chosen]);
        const present = new Set(still.map((row) => str(row, 'id').toLowerCase()));
        components = chosen.filter((id) => present.has(id));
        // none left: never widened to the whole page (an empty choice)
        if (components.length === 0) return { result: 'changed' };
      }
      const [own] = await query(
        "SELECT id, confirmed_at, unsubscribed_at FROM subscribers WHERE org_id = $1 AND page_id = $2 AND type = 'telegram' AND value = $3 FOR NO KEY UPDATE",
        [orgId, pageId, chatId],
      );
      const holds = own !== undefined && dateOrNull(own, 'confirmed_at') !== null && dateOrNull(own, 'unsubscribed_at') === null;
      if (!holds && (await placesHeld(query, orgId, pageId, this.cap)) >= this.cap) return { result: 'full' };
      if (own === undefined) {
        await query(
          "INSERT INTO subscribers (org_id, id, page_id, type, value, component_ids, confirmed_at) VALUES ($1, $2, $3, 'telegram', $4, $5::uuid[], $6)",
          [orgId, uuidv7(), pageId, chatId, components, deps.now],
        );
      } else {
        // a stopped chat is subscribed again; a subscribed one keeps its first confirmation and takes the newer choice
        await query(
          `UPDATE subscribers SET component_ids = $3::uuid[], confirmed_at = CASE WHEN unsubscribed_at IS NULL THEN coalesce(confirmed_at, $4) ELSE $4 END,
                  unsubscribed_at = NULL, confirm_hash = NULL, confirm_issued_at = NULL
            WHERE org_id = $1 AND id = $2`,
          [orgId, str(own, 'id'), components, deps.now],
        );
      }
      await query('DELETE FROM subscribers WHERE org_id = $1 AND id = $2', [orgId, decoded.subscriberId]);
      return { result: holds ? 'updated' : 'subscribed', page: str(page, 'name') };
    });
  }
}

/** The ids of a uuid[] column as the driver gives it (an array of strings, or the text form `{a,b}`). */
function uuidList(value: unknown): string[] {
  const items = Array.isArray(value) ? value : typeof value === 'string' && value.startsWith('{') && value.endsWith('}') ? value.slice(1, -1).split(',').filter((v) => v !== '') : null;
  if (items === null || !items.every((item): item is string => typeof item === 'string' && UUID.test(item.toLowerCase()))) {
    throw new FoundationError('a stored list of components is not a list of uuids');
  }
  return items.map((item) => item.toLowerCase());
}

type Language = 'ru' | 'en';
/** The page name as shown in the answer: no control, format, bidi or separator characters, one space, at most MAX_SHOWN code points. */
const MAX_SHOWN = 40;
export function shownPageName(name: string): string {
  const clean = name
    .replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  const points = Array.from(clean);
  return points.length <= MAX_SHOWN ? clean : `${points.slice(0, MAX_SHOWN - 1).join('')}…`;
}

const TEXTS: Readonly<Record<Language, Readonly<Record<StartAnswer['result'], (page: string) => string>>>> = {
  ru: {
    subscribed: (page) => `Dozor: вы подписаны на обновления «${page}». Ссылка для отписки есть в каждом сообщении.`,
    updated: (page) => `Dozor: подписка на «${page}» обновлена. Ссылка для отписки есть в каждом сообщении.`,
    invalid: () => 'Ссылка подписки недействительна или уже использована. Подпишитесь на странице статуса ещё раз.',
    expired: () => 'Ссылка подписки устарела. Подпишитесь на странице статуса ещё раз.',
    full: () => 'Эта страница статуса больше не принимает подписчиков.',
    limited: () => 'Слишком много попыток. Попробуйте позже.',
    unavailable: () => 'Эта страница статуса сейчас не принимает подписки.',
    changed: () => 'Выбранных компонентов больше нет на странице статуса. Подпишитесь ещё раз.',
  },
  en: {
    subscribed: (page) => `Dozor: you are subscribed to updates of "${page}". Every message has a link to unsubscribe.`,
    updated: (page) => `Dozor: your subscription to "${page}" is updated. Every message has a link to unsubscribe.`,
    invalid: () => 'This subscription link is not valid or was used already. Subscribe on the status page again.',
    expired: () => 'This subscription link has expired. Subscribe on the status page again.',
    full: () => 'This status page takes no more subscribers.',
    limited: () => 'Too many attempts. Try again later.',
    unavailable: () => 'This status page takes no subscriptions now.',
    changed: () => 'The components you chose are no longer on the status page. Subscribe again.',
  },
};

/** The answer in the chat: Russian, English for an English Telegram; at most 200 characters (the webhook answer's contract). */
export function startText(answer: StartAnswer, languageCode: string | undefined): string {
  const language: Language = languageCode?.toLowerCase().startsWith('en') === true ? 'en' : 'ru';
  const page = 'page' in answer ? shownPageName(answer.page) : '';
  return TEXTS[language][answer.result](page === '' ? 'Status' : page);
}
