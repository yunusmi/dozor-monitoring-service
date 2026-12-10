// How the link of an invite reaches the invited address (T-251). The request that makes the invite (create or resend) writes ONE outbox
// row of kind `invite_email` in its own transaction, so the letter commits or rolls back with the invite; the worker sends it
// (apps/worker/src/notifier/invite) with the retries of the outbox: a mail server that is down for a few minutes delays the letter, it does
// not lose it (5 attempts at about 0, 30, 90, 210 and 450 s, owner 2026-12-10; a longer outage fails the row and the admin resends,
// README.md). The API itself sends no invite mail and has no SMTP connection for it.
// The row is `{v: 1, inviteId, locale, token}` and nothing else (the CHECK outbox_invite_check of migration 0004-03): the token is
// encrypted with the keyring of the process (ENCRYPTION_KEY, envelope purpose invite-token, bound to the company and the invite), so the
// database still never holds a usable token. The address, the company name and the expiry are read by the worker when it sends; it also
// checks the token against the hash of the invite, so a revoked, replaced, resent or accepted invite gets no (further) letter.
// Nothing here logs: no address, token or link ever reaches a log.
import { Inject, Injectable } from '@nestjs/common';
import { encrypt } from '@dozor/crypto/envelope';
import type { Keyring } from '@dozor/crypto/keyring';
import type { Secret } from '@dozor/crypto/redact';
import type { TenantScope } from '@dozor/database/client';
import { type ApiModels, KEYRING } from '../../app/index.ts';

export const INVITE_DELIVERY = Symbol('dozor.orgs.invite-delivery');

/** The outbox kind of the letter of an invite (OUTBOX_KINDS of @dozor/database). */
export const INVITE_EMAIL_KIND = 'invite_email';

export type InviteLocale = 'ru' | 'en';

export interface InviteLetter {
  readonly inviteId: string;
  /** The language of the sender (the invited person has no account yet). */
  readonly locale: InviteLocale;
  /** Shown once in the link, never logged; stored only encrypted, in the outbox row of the letter. */
  readonly token: Secret<string>;
}

/** The payload the worker reads (InviteLetterSchema of apps/worker/src/notifier/invite/payload.ts; orgs.test.ts pins both). */
export interface InviteLetterPayload {
  readonly v: 1;
  readonly inviteId: string;
  readonly locale: InviteLocale;
  /** base64 of the envelope of the token. */
  readonly token: string;
}

export interface InviteDelivery {
  /** Writes the letter in the transaction of `scope`: it leaves only if the invite commits. Throws when it cannot (the request fails). */
  deliver(scope: TenantScope<ApiModels>, letter: InviteLetter): Promise<void>;
}

export function invitePayload(keyring: Keyring, orgId: string, letter: InviteLetter): InviteLetterPayload {
  const sealed = encrypt(keyring, { purpose: 'invite-token', orgId, inviteId: letter.inviteId }, letter.token);
  return { v: 1, inviteId: letter.inviteId, locale: letter.locale, token: sealed.toString('base64') };
}

/** The delivery of the process: one outbox row per letter (create and resend each write one). */
@Injectable()
export class OutboxInviteDelivery implements InviteDelivery {
  constructor(@Inject(KEYRING) private readonly keyring: Keyring) {}

  async deliver(scope: TenantScope<ApiModels>, letter: InviteLetter): Promise<void> {
    const payload = invitePayload(this.keyring, scope.orgId, letter);
    await scope.query(`INSERT INTO outbox (org_id, kind, payload) VALUES ($1, '${INVITE_EMAIL_KIND}', $2::jsonb)`, [scope.orgId, JSON.stringify(payload)]);
  }
}
