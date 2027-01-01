// The account notices (T-427): one outbox row of kind ownership_email or telegram_moved_email, one letter. Everything is read again in one
// transaction of the company of the row when it is taken, and the letter is sent after it (no transaction waits for SMTP):
//   - the recipient (the person named by the payload) is read by id: their address and whether it is verified. The scope carries the
//     recipient as app.user_id, so the row of the account is read through its own policy (`self`), also when the person is no longer a
//     member: a former owner whom the new owner removed at once still gets the letter that tells them about the transfer;
//   - ownership_email also reads the company name now and the other side of the transfer, as a member of the company (name, else address);
//     a counterpart who is no longer a member is not named (the text says "another member" / "the former owner");
//   - no account (deleted) -> recipient_gone; an address that is not verified -> address_unverified; no company row -> company_gone. These
//     rows are written expired (no attempt counted) and nothing is sent.
// Outcomes of the mailer as for every mail (email/email.ts mailOutcome): temporary -> retry with the backoff of the outbox (default
// max_attempts 5, base 30 s doubling), permanent -> failed, unknown -> failed (never retried automatically). The Message-ID is that of the
// row, the same for every attempt. The log is the consumer's: outbox id, kind and reason code only, never an address, a name or a user id.
import type { Mailer } from '@dozor/mailer/mailer';
import type { AccountHandler, DeliveryOutcome, TakenAccountRow } from '../core/consumer.ts';
import { SCOPE_TIMEOUT_MS } from '../core/params.ts';
import type { Query } from '../core/rows.ts';
import { mailOutcome, messageIdOf } from '../email/email.ts';
import { letterMail } from '../email/notice-mail.ts';
import type { AccountLocale, OwnershipLetterPayload, TelegramMovedPayload } from './payload.ts';
import { type Letter, oneLine, renderOwnershipMail, renderTelegramMovedMail } from './render.ts';

/** The scope of a company with the acting person (`TenantOptions.userId` of @dozor/database): an AppDatabase is one. */
export interface AccountRunner {
  tenant<T>(orgId: string, options: { readonly timeoutMs?: number; readonly userId: string }, fn: (scope: { readonly query: Query }) => Promise<T>): Promise<T>;
}

export interface AccountMailOptions {
  readonly app: AccountRunner;
  readonly mailer: Pick<Mailer, 'send'>;
  /** Domain of the Message-IDs, as for every mail of the notifier (NOTIFIER_MESSAGE_ID_DOMAIN). */
  readonly messageIdDomain: string;
  /** PUBLIC_URL of the web app: the origin of the mark and of the button of the HTML part (T-485, T-557); absent or null: plain text only. */
  readonly brandOrigin?: string | null;
}

export type AccountCancel = 'recipient_gone' | 'address_unverified' | 'company_gone';

type Prepared = { readonly status: 'send'; readonly to: string; readonly letter: Letter; readonly locale: AccountLocale; readonly kind: 'ownership' | 'telegram' } | { readonly status: 'cancel'; readonly reason: AccountCancel };

const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/** The address of an account with a verified address, or why there is none. */
async function addressOf(query: Query, userId: string): Promise<{ readonly to: string } | { readonly cancel: AccountCancel }> {
  const [account] = await query('SELECT email, email_verified_at FROM users WHERE id = $1', [userId]);
  const to = text(account?.['email']);
  if (account === undefined || to === null) return { cancel: 'recipient_gone' };
  const verified = account['email_verified_at'];
  if (!(verified instanceof Date) || !Number.isFinite(verified.getTime())) return { cancel: 'address_unverified' };
  return { to };
}

/** The button of an account letter: the members of the company after a transfer, the profile (where Telegram is linked) after a move. */
const BUTTONS: Readonly<Record<'ownership' | 'telegram', Readonly<Record<AccountLocale, { label: string; path: string }>>>> = {
  ownership: { ru: { label: 'Открыть участников', path: '/settings/team' }, en: { label: 'Open the members', path: '/settings/team' } },
  telegram: { ru: { label: 'Открыть профиль', path: '/profile' }, en: { label: 'Open the profile', path: '/profile' } },
};

export class AccountMailSender implements AccountHandler {
  readonly #o: AccountMailOptions;

  constructor(options: AccountMailOptions) {
    this.#o = options;
  }

  async handle(row: TakenAccountRow, signal: AbortSignal): Promise<DeliveryOutcome> {
    const { message } = row;
    const recipient = message.kind === 'ownership_letter' ? recipientOf(message.payload) : message.payload.userId;
    const prepared = await this.#o.app.tenant(row.orgId, { timeoutMs: SCOPE_TIMEOUT_MS, userId: recipient }, ({ query }) =>
      message.kind === 'ownership_letter' ? prepareOwnership(query, row.orgId, message.payload) : prepareTelegramMoved(query, message.payload),
    );
    if (prepared.status === 'cancel') return { kind: 'cancelled', reason: prepared.reason };
    const { subject } = prepared.letter;
    // T-557: the layout of mails/ with one button to the page where the person acts on it
    const mail = letterMail({ lang: prepared.locale, subject, text: prepared.letter.text, button: BUTTONS[prepared.kind][prepared.locale] }, this.#o.brandOrigin);
    const { text: body, html } = mail;
    try {
      await this.#o.mailer.send(
        { to: prepared.to, subject, text: body, ...(html === undefined ? {} : { html }), messageId: messageIdOf(row.id, this.#o.messageIdDomain), kind: 'auth' },
        { signal },
      );
      return { kind: 'sent' };
    } catch (error) {
      return mailOutcome(error);
    }
  }
}

function recipientOf(payload: OwnershipLetterPayload): string {
  return payload.recipient === 'previous_owner' ? payload.previousOwnerId : payload.newOwnerId;
}

async function prepareOwnership(query: Query, orgId: string, payload: OwnershipLetterPayload): Promise<Prepared> {
  const address = await addressOf(query, recipientOf(payload));
  if ('cancel' in address) return { status: 'cancel', reason: address.cancel };
  const [org] = await query('SELECT name FROM orgs WHERE id = $1', [orgId]);
  const company = oneLine(text(org?.['name']));
  if (company === null) return { status: 'cancel', reason: 'company_gone' };
  const otherId = payload.recipient === 'previous_owner' ? payload.newOwnerId : payload.previousOwnerId;
  const [other] = await query('SELECT u.name, u.email FROM users u JOIN memberships m ON m.user_id = u.id AND m.org_id = $1 WHERE u.id = $2', [orgId, otherId]);
  const named = other === undefined ? null : (oneLine(text(other['name'])) ?? oneLine(text(other['email'])));
  return { status: 'send', to: address.to, letter: renderOwnershipMail({ recipient: payload.recipient, locale: payload.locale, company, other: named }), locale: payload.locale, kind: 'ownership' };
}

async function prepareTelegramMoved(query: Query, payload: TelegramMovedPayload): Promise<Prepared> {
  const address = await addressOf(query, payload.userId);
  if ('cancel' in address) return { status: 'cancel', reason: address.cancel };
  return { status: 'send', to: address.to, letter: renderTelegramMovedMail(payload.locale), locale: payload.locale, kind: 'telegram' };
}
