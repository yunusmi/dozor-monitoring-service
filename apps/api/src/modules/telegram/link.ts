// Linking a Telegram account to a Dozor account (T-302). README.md here, "Linking a Telegram account".
//  1. POST /api/v1/me/telegram/link (signed-in person, account scope): a code of @dozor/crypto/hmac signTelegramLinkCode (keyring label
//     dozor/v1/mac/telegram-link: person, random link id, expiry) in `https://t.me/<shared bot>?start=<code>`. The issue is written to
//     account_audit_log (action me.telegram.link, object telegram_link/<link id>) in the transaction of the request.
//  2. The person opens the link and presses «Start»: Telegram posts `/start <code>` to /api/v1/telegram/webhook/shared. Only a private
//     chat with a person (chat id = sender id, sender not a bot) of the shared bot is read; anything else is answered with nothing.
//  3. The code is verified (MAC under every keyring key, expiry) before any database access; a forged or expired code changes nothing.
//  4. In the account scope of the person named by the code (app.user_id; RLS shows and changes only that person's rows):
//     the users row FOR NO KEY UPDATE (two /start of one person run one after the other), then the ledger: the code must be the person's
//     NEWEST issued link and must not be used yet. The ledger is account_audit_log itself: append only (dozor_app may SELECT and INSERT,
//     never UPDATE or DELETE), written in the same transaction as the change it records, so an issue or a use that is not in it never
//     happened. A used code, or an older code after a newer one was issued, changes nothing.
//  5. The person keeps ONE telegram contact (X1 shows one): the row of this Telegram id is refreshed, else the oldest telegram row gets the
//     new id, else a row is inserted; further telegram rows of the person are deleted. verified_at = the time of the request.
//  6. The use is audited (action telegram.link, object telegram_link/<link id>, source telegram, contact id and outcome; never the
//     Telegram id or the code). It commits with the request (PublicScopes); the answer is one sendMessage into that private chat.
// The Telegram id may be linked to other Dozor accounts too: this scope cannot see them (RLS), nothing of them is read or changed.
// A company chat button pressed by such an account is refused as ambiguous (ack.ts); a personal button still works.
import { verifyTelegramLinkCode } from '@dozor/crypto/hmac';
import type { Keyring } from '@dozor/crypto/keyring';
import { type UserScope, uuidv7 } from '@dozor/database/client';
import { AuditRecorder } from '../../app/audit.ts';
import { type ApiModels, FoundationError, type PublicScopes } from '../../app/index.ts';

/**
 * INTERIM (owner question of T-302): how long a link works. Ten minutes like the pairing code of the mobile app (auth settings
 * pairingMs): long enough to switch to Telegram, short for a link that binds whatever Telegram account opens it first.
 */
export const TELEGRAM_LINK_TTL_MS = 10 * 60_000;

/** The ledger: the action of an issue (the endpoint id) and of a use, both on object type telegram_link with the link id. */
export const LINK_ISSUED = 'me.telegram.link';
export const LINK_USED = 'telegram.link';
export const LINK_OBJECT = 'telegram_link';

/**
 * `linked`: this Telegram account is now the person's contact; `already`: it was already (a repeated /start of a used code, or a new
 * code of the same Telegram account); `ignored`: not a /start of a person in a private chat of the shared bot (no answer at all).
 */
export type LinkResult = 'linked' | 'already' | 'invalid' | 'expired' | 'used' | 'superseded' | 'ignored';

export interface LinkMessage {
  /** `shared` or a channel id (secret.ts botOf). */
  readonly bot: string;
  readonly text: string | undefined;
  readonly fromId: number | null;
  readonly fromBot: boolean;
  readonly chatId: number;
  readonly chatType: string;
}

export interface LinkDeps {
  /** The request-owned scopes of the webhook; only the account scope of the person of the code is opened. */
  readonly scopes: Pick<PublicScopes, 'user'>;
  readonly keyring: Keyring;
  readonly now: Date;
}

/** `/start <payload>`, also `/start@bot <payload>`; null for any other text (also a bare /start). Bounded before the regex. */
const START = /^\/start(?:@[A-Za-z0-9_]{1,64})? +([^ ]{1,100}) *$/;
const MAX_TEXT = 200;

export function startPayload(text: string | undefined): string | null {
  if (typeof text !== 'string' || text.length > MAX_TEXT) return null;
  return START.exec(text)?.[1] ?? null;
}

/** A private chat of a person with the bot: the only place a link is taken (a group or a bot never links anybody). */
function personOf(message: LinkMessage): number | null {
  const from = message.fromId;
  if (from === null || message.fromBot || message.chatType !== 'private' || message.chatId !== from) return null;
  return Number.isSafeInteger(from) && from > 0 ? from : null;
}

/** The Telegram contact rows of the person, oldest first, locked (one of them may be updated, the others deleted). */
async function telegramRows(scope: UserScope<ApiModels>): Promise<{ id: string; value: string; verified: boolean }[]> {
  const rows = await scope.query(
    `SELECT id, value, verified_at FROM user_contacts WHERE user_id = $1 AND type = 'telegram' ORDER BY created_at, id FOR UPDATE`,
    [scope.userId],
  );
  return rows.map((row) => ({ id: String(row['id']), value: String(row['value']), verified: row['verified_at'] !== null && row['verified_at'] !== undefined }));
}

export async function linkTelegram(deps: LinkDeps, message: LinkMessage, sharedBot: string): Promise<LinkResult> {
  if (message.bot !== sharedBot) return 'ignored';
  const telegramId = personOf(message);
  const payload = startPayload(message.text);
  if (telegramId === null || payload === null) return 'ignored';
  const check = verifyTelegramLinkCode(deps.keyring, payload, deps.now.getTime());
  if (check.status === 'invalid') return 'invalid';
  if (check.status === 'expired') return 'expired';
  const value = String(telegramId);
  return deps.scopes.user(check.userId, async (scope) => {
    const { models, transaction, userId } = scope;
    const user = await models.User.findOne({ where: { id: userId }, attributes: ['id'], transaction, lock: transaction.LOCK.NO_KEY_UPDATE });
    // the account was deleted after the link was issued
    if (user === null) return 'invalid';
    const used = await scope.query(
      'SELECT 1 FROM account_audit_log WHERE user_id = $1 AND action = $2 AND object_type = $3 AND object_id = $4 LIMIT 1',
      [userId, LINK_USED, LINK_OBJECT, check.linkId],
    );
    const rows = await telegramRows(scope);
    const same = rows.find((row) => row.value === value);
    if (used.length > 0) return same?.verified === true ? 'already' : 'used';
    const [newest] = await scope.query(
      'SELECT object_id FROM account_audit_log WHERE user_id = $1 AND action = $2 AND object_type = $3 ORDER BY at DESC, id DESC LIMIT 1',
      [userId, LINK_ISSUED, LINK_OBJECT],
    );
    if (newest?.['object_id'] !== check.linkId) return 'superseded';
    const keep = same ?? rows[0];
    let contactId: string;
    if (keep === undefined) {
      contactId = uuidv7();
      await scope.query(`INSERT INTO user_contacts (user_id, id, type, value, verified_at) VALUES ($1, $2, 'telegram', $3, $4)`, [userId, contactId, value, deps.now]);
    } else {
      contactId = keep.id;
      const updated = await scope.query('UPDATE user_contacts SET value = $3, verified_at = $4 WHERE user_id = $1 AND id = $2 RETURNING id', [userId, contactId, value, deps.now]);
      if (updated.length !== 1) throw new FoundationError('a locked telegram contact was not updated');
    }
    const others = rows.filter((row) => row.id !== contactId).map((row) => row.id);
    if (others.length > 0) await scope.query(`DELETE FROM user_contacts WHERE user_id = $1 AND type = 'telegram' AND id = ANY ($2::uuid[])`, [userId, others]);
    const outcome = same === undefined ? (keep === undefined ? 'added' : 'replaced') : 'refreshed';
    // The Telegram id is personal data and the code a credential: neither is audited. Source telegram (Q-62 answer 5).
    await new AuditRecorder(LINK_USED, { type: 'user', id: userId, source: 'telegram' }, null).recordIn(scope, {
      action: LINK_USED,
      objectType: LINK_OBJECT,
      objectId: check.linkId,
      after: { contact_id: contactId, outcome, ...(others.length > 0 ? { removed_contacts: others.length } : {}) },
    });
    return same?.verified === true ? 'already' : 'linked';
  });
}

/** The answer in the private chat (sendMessage of the webhook answer), Russian first, English for an English Telegram. */
const TEXTS: Readonly<Record<'ru' | 'en', Readonly<Record<Exclude<LinkResult, 'ignored'>, string>>>> = {
  ru: {
    linked: 'Telegram подключён к вашему аккаунту Dozor',
    already: 'Этот Telegram уже подключён к вашему аккаунту Dozor',
    invalid: 'Ссылка недействительна. Получите новую в профиле Dozor',
    expired: 'Ссылка устарела. Получите новую в профиле Dozor',
    used: 'Ссылка уже использована. Получите новую в профиле Dozor',
    superseded: 'Эта ссылка заменена более новой. Откройте последнюю ссылку из профиля Dozor',
  },
  en: {
    linked: 'Telegram is now connected to your Dozor account',
    already: 'This Telegram is already connected to your Dozor account',
    invalid: 'This link is not valid. Get a new one in your Dozor profile',
    expired: 'This link has expired. Get a new one in your Dozor profile',
    used: 'This link was already used. Get a new one in your Dozor profile',
    superseded: 'A newer link replaced this one. Open the latest link from your Dozor profile',
  },
};

export function linkText(result: Exclude<LinkResult, 'ignored'>, languageCode: string | undefined): string {
  return TEXTS[languageCode?.toLowerCase().startsWith('en') === true ? 'en' : 'ru'][result];
}
