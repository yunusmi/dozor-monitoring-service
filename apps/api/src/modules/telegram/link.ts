// Linking a Telegram account to a Dozor account (T-302, T-371). README.md here, "Linking a Telegram account".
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
//  5. The last account owns a Telegram id (T-371, owner answer to the T-302 question): a claim of the id (telegram_claims, migration
//     0004-18) lets this transaction delete the telegram contacts of exactly that id of every other account; the claim is deleted again
//     before the commit. Its key is the id alone, so two accounts linking one Telegram account wait for each other and the later one wins.
//     Lock order (no cycle, T-371 review r1): the transaction claims the new id AND every Telegram id the person holds now, all in one
//     sorted order, before it deletes or locks any contact row. A contact row of a Telegram id is only deleted (another account's) or
//     locked (the own ones) by the holder of the claim of that id, so every wait between two /start is a wait on a claim, and claims are
//     taken in one order. Example, a crossed swap: A holds T1, B holds T2; T2 opens A's link while T1 opens B's link. Both claim T1 first,
//     one waits for the other, and the ids swap (A ends with T2, B with T1). Claiming only the new id would let each delete the other's
//     row and then wait for its own row the other holds: 40P01.
//  6. The person keeps ONE telegram contact (X1 shows one): the row of this Telegram id is refreshed, else the oldest telegram row gets the
//     new id, else a row is inserted; further telegram rows of the person are deleted. verified_at = the time of the request.
//  7. The use is audited (action telegram.link, object telegram_link/<link id>, source telegram, contact id, outcome and the NUMBER of
//     accounts the id was taken from; never the Telegram id, the code or the other accounts). It commits with the request (PublicScopes);
//     the answer is one sendMessage into that private chat, naming the account by its masked e-mail (maskEmail) so that a person who
//     opened somebody else's link sees whose account it was.
//  8. The accounts that lose the id get a letter (T-425, owner answer Q-136): one outbox row of kind telegram_moved_email per account,
//     in this transaction, written while the claim is held and BEFORE their contacts are deleted (the policy claim_moved_mail of
//     migration 0004-22 lets the account scope write the row only for an account that still holds a contact of a claimed id). The row
//     goes under the oldest company of the CALLER (the outbox is per company; the letter needs none of it, the worker reads only the
//     recipient's account). A caller without a company cannot write the letter, so it does not take an id another account holds (fail
//     closed, T-425 security review): the answer `needs_company`, nothing written, the link stays unused; an id nobody else holds links
//     without a company as before. Payload {v: 1, userId, locale} only (CHECK of 0004-20): no
//     Telegram id, no address, no other account; the letter neither names nor masks the account that took the Telegram (T-427).
//     Nothing here logs.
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
 * `linked` and `already` name the account (`account`, maskEmail); the refusals name nothing (a forwarded used link shows no account).
 * `needs_company` (T-425): another account holds this Telegram and the person of the link has no company, so it is not moved.
 */
/** What is answered in the chat: every outcome but `ignored`. */
export type LinkAnswer =
  | { readonly result: 'linked' | 'already'; readonly account: string }
  | { readonly result: 'invalid' | 'expired' | 'used' | 'superseded' | 'needs_company' };
export type LinkOutcome = LinkAnswer | { readonly result: 'ignored' };
export type LinkResult = LinkOutcome['result'];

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
  /** TELEGRAM_BOT_USERNAME: `/start@<name>` is read only for this bot (startPayload). */
  readonly botUsername: string | null;
}

const START = /^\/start(?:@([A-Za-z0-9_]{1,64}))? +([^ ]{1,100}) *$/;
const MAX_TEXT = 200;

/**
 * `/start <payload>`, also `/start@<bot> <payload>` when <bot> is the shared bot (TELEGRAM_BOT_USERNAME, letter case ignored like
 * Telegram does); null for any other text (also a bare /start, and a command addressed to another bot of the group, T-372 security
 * review). Without a configured username only the form without `@` is read. Bounded before the regex.
 */
export function startPayload(text: string | undefined, botUsername: string | null): string | null {
  if (typeof text !== 'string' || text.length > MAX_TEXT) return null;
  const match = START.exec(text);
  if (match === null) return null;
  const to = match[1];
  if (to !== undefined && (botUsername === null || to.toLowerCase() !== botUsername.toLowerCase())) return null;
  return match[2] ?? null;
}

const MASK = '***';
/** The longest top-level domain shown; a longer one (or one with other characters) is left out. */
const MAX_TLD = 24;
const SHOWN = /^[\p{L}\p{N}]$/u;
const TLD = /^[\p{L}\p{N}-]+$/u;
/** The first character of a part when it is a letter or a digit, else nothing (no control, bidi or format character reaches the chat). */
const firstOf = (part: string): string => {
  const [first = ''] = part;
  return SHOWN.test(first) ? first : '';
};

/**
 * The account named in the answer to /start (T-371): the first character of the local part and of the domain, and the top-level domain:
 * `ivan.petrov@example.com` -> `i***@e***.com`. Enough for a person to see that it is not their own account, little for whoever opens a
 * forwarded link. At most 2 + 3 + 1 + 2 + 3 + 1 + 24 = 36 UTF-16 units, so the answer stays within the 200 characters of the contract
 * whatever the stored address (up to 254 characters). A value without `@` (the CHECK of users.email makes it impossible) shows `***`.
 */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at <= 0 || at === email.length - 1) return MASK;
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  const dot = domain.lastIndexOf('.');
  const tld = dot > 0 ? domain.slice(dot + 1) : '';
  const shownTld = tld.length > 0 && tld.length <= MAX_TLD && TLD.test(tld) ? `.${tld}` : '';
  return `${firstOf(local)}${MASK}@${firstOf(domain)}${MASK}${shownTld}`;
}

/** A private chat of a person with the bot: the only place a link is taken (a group or a bot never links anybody). */
function personOf(message: LinkMessage): number | null {
  const from = message.fromId;
  if (from === null || message.fromBot || message.chatType !== 'private' || message.chatId !== from) return null;
  return Number.isSafeInteger(from) && from > 0 ? from : null;
}

/** The Telegram contact rows of the person, oldest first; locked when one of them is to be updated and the others deleted. */
async function telegramRows(scope: UserScope<ApiModels>, lock: boolean): Promise<{ id: string; value: string; verified: boolean }[]> {
  const rows = await scope.query(
    `SELECT id, value, verified_at FROM user_contacts WHERE user_id = $1 AND type = 'telegram' ORDER BY created_at, id${lock ? ' FOR UPDATE' : ''}`,
    [scope.userId],
  );
  return rows.map((row) => ({ id: String(row['id']), value: String(row['value']), verified: row['verified_at'] !== null && row['verified_at'] !== undefined }));
}

/**
 * What a /start can ever claim or take: the text of a positive safe integer (the CHECK of telegram_claims.telegram_id is the same).
 * A telegram contact with another value (written past this module) is never the new id of a /start, so no other transaction deletes or
 * waits for it, and it needs no claim.
 */
const CLAIMABLE = /^[1-9][0-9]{0,15}$/;

/**
 * The claims of one /start (step 5): the new id and every claimable id the person holds now, in one sorted order (the same in every
 * transaction, so two /start never wait for each other in a cycle). Runs before any contact row is deleted or locked; the person's own
 * ids cannot change meanwhile: only the person's own /start adds one (serialised by the users row), and another account deletes one only
 * while it holds its claim. Returns the claimed ids, released again by releaseClaims in the same transaction.
 */
async function claimAll(scope: UserScope<ApiModels>, value: string): Promise<readonly string[]> {
  const current = (await telegramRows(scope, false)).map((row) => row.value).filter((held) => CLAIMABLE.test(held));
  const ids = [...new Set([value, ...current])].sort();
  for (const id of ids) {
    const claimed = await scope.query('INSERT INTO telegram_claims (user_id, telegram_id) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING user_id', [scope.userId, id]);
    // A claim outlives no transaction; one left behind (or a conflict that did not wait) would keep the id where it is: fail closed.
    if (claimed.length !== 1) throw new FoundationError('a Telegram id could not be claimed');
  }
  return ids;
}

/**
 * Takes the Telegram id from every other account under its claim: the DELETE of the telegram contacts of exactly that id that are not
 * the caller's, and the count of the accounts they belonged to.
 */
async function takeTelegram(scope: UserScope<ApiModels>, value: string): Promise<number> {
  const [taken] = await scope.query(
    `WITH gone AS (DELETE FROM user_contacts WHERE type = 'telegram' AND value = $1 AND user_id <> $2 RETURNING user_id)
     SELECT count(DISTINCT user_id)::int AS n FROM gone`,
    [value, scope.userId],
  );
  const accounts = taken?.['n'];
  if (typeof accounts !== 'number' || !Number.isSafeInteger(accounts) || accounts < 0) throw new FoundationError('the count of the accounts a Telegram id was taken from is not a number');
  return accounts;
}

/** The outbox kind of the letter to an account that lost its Telegram (OUTBOX kinds of migration 0004-20, sender of T-427). */
export const TELEGRAM_MOVED_KIND = 'telegram_moved_email';

/**
 * INTERIM (T-425 decision): the language of the letter. The account scope of the caller cannot read the users row of another account,
 * so the letter is written in Russian, the default of the product, whatever the language of the recipient's account.
 */
export const TELEGRAM_MOVED_LOCALE = 'ru';

export interface TelegramMovedPayload {
  readonly v: 1;
  readonly userId: string;
  readonly locale: typeof TELEGRAM_MOVED_LOCALE;
}

/** Exactly the keys the CHECK of 0004-20 and the worker accept: the recipient's id and the language, nothing else. */
export function telegramMovedPayload(userId: string): TelegramMovedPayload {
  return { v: 1, userId, locale: TELEGRAM_MOVED_LOCALE };
}

/**
 * Step 8: the letters to the accounts that hold the id now and lose it below. Under the claim of `value`, so the set cannot change before
 * takeTelegram deletes it. One statement for all letters; nothing is written when nobody else holds the id (`free`).
 * `no_company`: another account holds the id and the caller has no company to write its letter under. Nothing is written and the id must
 * not move (T-425 security review): an account made without a company would otherwise take the Telegram of an on-call person silently.
 */
async function mailPreviousHolders(scope: UserScope<ApiModels>, value: string): Promise<'free' | 'mailed' | 'no_company'> {
  const holders = (
    await scope.query(`SELECT DISTINCT user_id FROM user_contacts WHERE type = 'telegram' AND value = $1 AND user_id <> $2 ORDER BY user_id`, [value, scope.userId])
  ).map((row) => row['user_id']);
  if (holders.length === 0) return 'free';
  if (!holders.every((id): id is string => typeof id === 'string')) throw new FoundationError('an account that holds a Telegram id has no id');
  const [company] = await scope.query('SELECT org_id FROM memberships WHERE user_id = $1 ORDER BY created_at, org_id LIMIT 1', [scope.userId]);
  if (company === undefined) return 'no_company';
  const orgId = company['org_id'];
  if (typeof orgId !== 'string') throw new FoundationError('a company of the caller has no id');
  await scope.query('INSERT INTO outbox (org_id, kind, payload) SELECT $1, $2, letter FROM unnest($3::jsonb[]) AS letter', [
    orgId,
    TELEGRAM_MOVED_KIND,
    holders.map((id) => JSON.stringify(telegramMovedPayload(id))),
  ]);
  return 'mailed';
}

async function releaseClaims(scope: UserScope<ApiModels>, ids: readonly string[]): Promise<void> {
  const released = await scope.query('DELETE FROM telegram_claims WHERE user_id = $1 AND telegram_id = ANY ($2::text[]) RETURNING telegram_id', [scope.userId, [...ids]]);
  if (released.length !== ids.length) throw new FoundationError('a Telegram claim of this transaction is gone');
}

export async function linkTelegram(deps: LinkDeps, message: LinkMessage, sharedBot: string): Promise<LinkOutcome> {
  if (message.bot !== sharedBot) return { result: 'ignored' };
  const telegramId = personOf(message);
  const payload = startPayload(message.text, deps.botUsername);
  if (telegramId === null || payload === null) return { result: 'ignored' };
  const check = verifyTelegramLinkCode(deps.keyring, payload, deps.now.getTime());
  if (check.status === 'invalid') return { result: 'invalid' };
  if (check.status === 'expired') return { result: 'expired' };
  const value = String(telegramId);
  return deps.scopes.user(check.userId, async (scope): Promise<LinkOutcome> => {
    const { models, transaction, userId } = scope;
    const user = await models.User.findOne({ where: { id: userId }, attributes: ['id', 'email'], transaction, lock: transaction.LOCK.NO_KEY_UPDATE });
    // the account was deleted after the link was issued
    if (user === null) return { result: 'invalid' };
    const account = maskEmail(user.email);
    const used = await scope.query(
      'SELECT 1 FROM account_audit_log WHERE user_id = $1 AND action = $2 AND object_type = $3 AND object_id = $4 LIMIT 1',
      [userId, LINK_USED, LINK_OBJECT, check.linkId],
    );
    if (used.length > 0) {
      const same = (await telegramRows(scope, false)).find((row) => row.value === value);
      return same?.verified === true ? { result: 'already', account } : { result: 'used' };
    }
    const [newest] = await scope.query(
      'SELECT object_id FROM account_audit_log WHERE user_id = $1 AND action = $2 AND object_type = $3 ORDER BY at DESC, id DESC LIMIT 1',
      [userId, LINK_ISSUED, LINK_OBJECT],
    );
    if (newest?.['object_id'] !== check.linkId) return { result: 'superseded' };
    const claims = await claimAll(scope, value);
    // the letters first: the policy of the outbox row needs the contact of the account it is written for (step 8)
    if ((await mailPreviousHolders(scope, value)) === 'no_company') {
      // refused like a forged code: nothing changes, the link stays unused (it works once the person has a company)
      await releaseClaims(scope, claims);
      return { result: 'needs_company' };
    }
    const movedFrom = await takeTelegram(scope, value);
    const rows = await telegramRows(scope, true);
    // the claims were taken from these very rows: an unclaimed id here would break the lock order, so it fails closed
    if (rows.some((row) => CLAIMABLE.test(row.value) && !claims.includes(row.value))) throw new FoundationError('the telegram contacts changed while they were claimed');
    const same = rows.find((row) => row.value === value);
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
    await releaseClaims(scope, claims);
    const outcome = same === undefined ? (keep === undefined ? 'added' : 'replaced') : 'refreshed';
    // The Telegram id is personal data and the code a credential: neither is audited, nor which accounts lost the id (a count only).
    // Source telegram (Q-62 answer 5).
    await new AuditRecorder(LINK_USED, { type: 'user', id: userId, source: 'telegram' }, null).recordIn(scope, {
      action: LINK_USED,
      objectType: LINK_OBJECT,
      objectId: check.linkId,
      after: {
        contact_id: contactId,
        outcome,
        ...(others.length > 0 ? { removed_contacts: others.length } : {}),
        ...(movedFrom > 0 ? { moved_from_accounts: movedFrom } : {}),
      },
    });
    return same?.verified === true ? { result: 'already', account } : { result: 'linked', account };
  });
}

type Language = 'ru' | 'en';
type Named = 'linked' | 'already';
type Plain = Exclude<LinkResult, Named | 'ignored'>;

/** The answer in the private chat (sendMessage of the webhook answer), Russian first, English for an English Telegram. */
const NAMED: Readonly<Record<Language, Readonly<Record<Named, (account: string) => string>>>> = {
  ru: {
    linked: (account) => `Telegram подключён к аккаунту Dozor ${account}`,
    already: (account) => `Этот Telegram уже подключён к аккаунту Dozor ${account}`,
  },
  en: {
    linked: (account) => `Telegram is now connected to the Dozor account ${account}`,
    already: (account) => `This Telegram is already connected to the Dozor account ${account}`,
  },
};
const PLAIN: Readonly<Record<Language, Readonly<Record<Plain, string>>>> = {
  ru: {
    invalid: 'Ссылка недействительна. Получите новую в профиле Dozor',
    expired: 'Ссылка устарела. Получите новую в профиле Dozor',
    used: 'Ссылка уже использована. Получите новую в профиле Dozor',
    superseded: 'Эта ссылка заменена более новой. Откройте последнюю ссылку из профиля Dozor',
    needs_company: 'Этот Telegram уже привязан к другому аккаунту Dozor. Чтобы перенести его, сначала создайте компанию или вступите в неё',
  },
  en: {
    invalid: 'This link is not valid. Get a new one in your Dozor profile',
    expired: 'This link has expired. Get a new one in your Dozor profile',
    used: 'This link was already used. Get a new one in your Dozor profile',
    superseded: 'A newer link replaced this one. Open the latest link from your Dozor profile',
    needs_company: 'This Telegram is already linked to another Dozor account. To move it, first create or join a company',
  },
};

export function linkText(answer: LinkAnswer, languageCode: string | undefined): string {
  const language: Language = languageCode?.toLowerCase().startsWith('en') === true ? 'en' : 'ru';
  return 'account' in answer ? NAMED[language][answer.result](answer.account) : PLAIN[language][answer.result];
}
