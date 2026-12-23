// The letters of an ownership transfer (T-420, owner answer Q-135): the former and the new owner each get one, through the outbox and
// in the transaction of the transfer, so a letter leaves only if the transfer commits (the pattern of invite-delivery.ts, T-251).
//
// One outbox row per letter, kind `ownership_email`, payload `{v: 1, recipient, previousOwnerId, newOwnerId, locale}` and nothing
// else: no address, no name (no personal data in the outbox). The worker reads the address of the recipient, both names and the company
// name when it sends, and renders the RU or EN text by `locale` (the language of the recipient's account at the transfer).
//
// NOT IN THIS PACKAGE (T-420 report): the kind needs a migration of packages/database (outbox_kind_check, a CHECK of the payload,
// OUTBOX_KINDS) and a sender in apps/worker/src/notifier. Deploy order: the migration, the worker, then the API (as for invite_email).
// Nothing here logs.
import { Injectable } from '@nestjs/common';
import type { TenantScope } from '@dozor/database/client';
import type { ApiModels } from '../../app/index.ts';

export const OWNERSHIP_MAIL = Symbol('dozor.orgs.ownership-mail');

/** The outbox kind of the letters (OUTBOX_KINDS of @dozor/database once its migration lands). */
export const OWNERSHIP_EMAIL_KIND = 'ownership_email';

export type OwnershipLocale = 'ru' | 'en';
export type OwnershipRecipient = 'previous_owner' | 'new_owner';

export interface OwnershipLetter {
  readonly recipient: OwnershipRecipient;
  readonly previousOwnerId: string;
  readonly newOwnerId: string;
  readonly locale: OwnershipLocale;
}

/** The payload the worker reads; exactly these keys (the company is the org_id of the row). */
export interface OwnershipLetterPayload {
  readonly v: 1;
  readonly recipient: OwnershipRecipient;
  readonly previousOwnerId: string;
  readonly newOwnerId: string;
  readonly locale: OwnershipLocale;
}

export interface OwnershipMail {
  /** Writes both letters in the transaction of `scope`. Throws when it cannot: the transfer then fails and rolls back. */
  deliver(scope: TenantScope<ApiModels>, letters: readonly OwnershipLetter[]): Promise<void>;
}

/** A stored locale other than ru/en (none exists today: users.locale has a CHECK) is written as ru, the default of the product. */
export function ownershipLocale(value: unknown): OwnershipLocale {
  return value === 'en' ? 'en' : 'ru';
}

export function ownershipPayload(letter: OwnershipLetter): OwnershipLetterPayload {
  return { v: 1, recipient: letter.recipient, previousOwnerId: letter.previousOwnerId, newOwnerId: letter.newOwnerId, locale: letter.locale };
}

/** The letters of one transfer: the former owner first, then the new one, each in the language of their own account. */
export function ownershipLetters(previous: { readonly userId: string; readonly locale: unknown }, next: { readonly userId: string; readonly locale: unknown }): OwnershipLetter[] {
  const ids = { previousOwnerId: previous.userId, newOwnerId: next.userId };
  return [
    { recipient: 'previous_owner', ...ids, locale: ownershipLocale(previous.locale) },
    { recipient: 'new_owner', ...ids, locale: ownershipLocale(next.locale) },
  ];
}

/** The mail of the process: one outbox row per letter, in the transaction of the transfer. */
@Injectable()
export class OutboxOwnershipMail implements OwnershipMail {
  async deliver(scope: TenantScope<ApiModels>, letters: readonly OwnershipLetter[]): Promise<void> {
    for (const letter of letters) {
      await scope.query(`INSERT INTO outbox (org_id, kind, payload) VALUES ($1, '${OWNERSHIP_EMAIL_KIND}', $2::jsonb)`, [scope.orgId, JSON.stringify(ownershipPayload(letter))]);
    }
  }
}
