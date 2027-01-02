// The letter of an invite (T-251): one outbox row of kind invite_email, one letter. Everything is read again in one transaction of the
// company when the row is taken, and the letter is sent after it (no transaction waits for SMTP):
//   - the invite must still exist and not be accepted, and must not be past its expiry; otherwise nothing is sent (cancelled);
//   - the token of the row is decrypted (envelope purpose invite-token, bound to the company and the invite) and must still be the token of
//     the invite (its hash is invites.token_hash): a resend (new token, same id) or a replacement makes the older row `invite_replaced`;
//   - the address is the one of the invite row, the company name the one of the company now; the language is the sender's (payload).
// A token that cannot be decrypted (a key missing from ENCRYPTION_KEY, a damaged row) fails the row at once: no instance would do better.
// Outcomes of the mailer as for every mail (email/email.ts mailOutcome): temporary -> retry with the backoff of the outbox (default
// max_attempts 5, base 30 s doubling: attempts at about 0, 30, 90, 210 and 450 s, so an SMTP outage shorter than about 7.5 min delays the
// letter and a longer one fails the row, attempts_exhausted), permanent -> failed, unknown -> failed (never retried automatically).
// The log is the consumer's: outbox id, kind and reason code only, never the address, the token, the link or the company name.
import { decrypt, DecryptError } from '@dozor/crypto/envelope';
import type { Keyring } from '@dozor/crypto/keyring';
import { verifyToken } from '@dozor/crypto/tokens';
import type { Mailer } from '@dozor/mailer/mailer';
import type { DeliveryOutcome, InviteHandler, TakenInviteRow } from '../core/consumer.ts';
import { EMAIL_BODY_LIMIT, SCOPE_TIMEOUT_MS } from '../core/params.ts';
import type { Query, TenantRunner } from '../core/rows.ts';
import { mailOutcome, messageIdOf } from '../email/email.ts';
import { inviteMailHtml, renderInviteMail } from './render.ts';

export interface InviteMailOptions {
  readonly app: TenantRunner;
  readonly mailer: Pick<Mailer, 'send'>;
  /** ENCRYPTION_KEY: opens the token of the row. */
  readonly keyring: Keyring;
  /**
   * PUBLIC_URL of the web app (the API's): the link of the letter and (T-485, T-557) the origin of the mark and the button of its HTML part; null: the
   * letter carries the invite code and is plain text only.
   */
  readonly publicUrl: string | null;
  /** Domain of the Message-IDs, as for every mail of the notifier (NOTIFIER_MESSAGE_ID_DOMAIN). */
  readonly messageIdDomain: string;
}

export type InviteCancel = 'invite_gone' | 'invite_accepted' | 'invite_expired' | 'invite_replaced';

type Prepared =
  | { readonly status: 'send'; readonly to: string; readonly subject: string; readonly text: string; readonly html: string | undefined }
  | { readonly status: 'cancel'; readonly reason: InviteCancel }
  | { readonly status: 'fail'; readonly reason: 'token_unreadable' };

const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const time = (value: unknown): number | null => (value instanceof Date && Number.isFinite(value.getTime()) ? value.getTime() : null);

export class InviteMailSender implements InviteHandler {
  readonly #o: InviteMailOptions;

  constructor(options: InviteMailOptions) {
    if (options.publicUrl !== null && !/^https?:\/\/[^/]+$/.test(options.publicUrl)) throw new RangeError('publicUrl must be an origin without a path');
    this.#o = options;
  }

  async handle(row: TakenInviteRow, signal: AbortSignal): Promise<DeliveryOutcome> {
    const prepared = await this.#o.app.tenant(row.orgId, { timeoutMs: SCOPE_TIMEOUT_MS }, ({ query }) => this.#prepare(query, row));
    if (prepared.status === 'cancel') return { kind: 'cancelled', reason: prepared.reason };
    if (prepared.status === 'fail') return { kind: 'failed', reason: prepared.reason };
    try {
      await this.#o.mailer.send(
        {
          to: prepared.to,
          subject: prepared.subject,
          text: prepared.text,
          ...(prepared.html === undefined ? {} : { html: prepared.html }),
          messageId: messageIdOf(row.id, this.#o.messageIdDomain),
          kind: 'invite',
        },
        { signal },
      );
      return { kind: 'sent' };
    } catch (error) {
      return mailOutcome(error);
    }
  }

  async #prepare(query: Query, row: TakenInviteRow): Promise<Prepared> {
    const { orgId } = row;
    const { inviteId, locale, token: sealed } = row.message.payload;
    const [invite] = await query('SELECT email, token_hash, expires_at, accepted_at FROM invites WHERE org_id = $1 AND id = $2', [orgId, inviteId]);
    const to = text(invite?.['email']);
    const expiresAt = time(invite?.['expires_at']);
    if (invite === undefined || to === null || expiresAt === null) return { status: 'cancel', reason: 'invite_gone' };
    if (invite['accepted_at'] !== null) return { status: 'cancel', reason: 'invite_accepted' };
    // The API accepts an invite only while expires_at > now (orgs/accept.ts): exactly at the expiry it is dead, so no letter either.
    if (expiresAt <= row.nowMs) return { status: 'cancel', reason: 'invite_expired' };
    let token: string;
    try {
      token = decrypt(this.#o.keyring, { purpose: 'invite-token', orgId, inviteId }, Buffer.from(sealed, 'base64')).expose();
    } catch (error) {
      if (error instanceof DecryptError) return { status: 'fail', reason: 'token_unreadable' };
      throw error;
    }
    if (!verifyToken(token, 'invite', invite['token_hash'])) return { status: 'cancel', reason: 'invite_replaced' };
    const [org] = await query('SELECT name FROM orgs WHERE id = $1', [orgId]);
    const orgName = text(org?.['name']);
    if (orgName === null) return { status: 'cancel', reason: 'invite_gone' };
    const { subject, text: body } = renderInviteMail({ orgName, expiresAtMs: expiresAt, locale, token }, this.#o.publicUrl);
    // T-557: the layout of mails/invite with the button to the link; the text part keeps the link
    const html = inviteMailHtml({ orgName, expiresAtMs: expiresAt, locale, token }, this.#o.publicUrl, row.nowMs, EMAIL_BODY_LIMIT) ?? undefined;
    return { status: 'send', to, subject, text: body, html };
  }
}
