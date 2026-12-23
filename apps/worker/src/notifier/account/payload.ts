// Payloads of the outbox rows of the account notices (T-427): letters about an account, not about an incident.
//
//   ownership_email       {v: 1, recipient: previous_owner|new_owner, previousOwnerId, newOwnerId, locale: ru|en}
//                         written by the API in the transaction of an ownership transfer, one row per letter (apps/api/src/modules/orgs/
//                         ownership-mail.ts `ownershipPayload`, T-420); the company is the org_id of the row
//   telegram_moved_email  {v: 1, userId, locale: ru|en}
//                         the letter to an account whose Telegram was linked to another Dozor account (the API of T-425)
//
// Ids and the language only: no address, no name, no Telegram id, no other account. The CHECKs outbox_ownership_check and
// outbox_telegram_moved_check of migration 0004-20 hold the same shapes, so a row with anything else is never written. A row that does
// not match fails at once (never retried, never logged). No payload is ever logged.
import { z } from 'zod';

export const OWNERSHIP_KIND = 'ownership_email';
export const TELEGRAM_MOVED_KIND = 'telegram_moved_email';
export const ACCOUNT_KINDS: readonly string[] = [OWNERSHIP_KIND, TELEGRAM_MOVED_KIND];

/** The same pattern as the CHECKs of 0004-20: a lowercase uuid, as Postgres prints one. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const Locale = z.enum(['ru', 'en']);
export type AccountLocale = z.infer<typeof Locale>;

export const OwnershipLetterSchema = z
  .strictObject({
    v: z.literal(1),
    recipient: z.enum(['previous_owner', 'new_owner']),
    previousOwnerId: z.string().regex(UUID),
    newOwnerId: z.string().regex(UUID),
    /** The language of the recipient's account at the transfer. */
    locale: Locale,
  })
  // as the CHECK: nobody transfers a company to themselves
  .refine((letter) => letter.previousOwnerId !== letter.newOwnerId);
export type OwnershipLetterPayload = z.infer<typeof OwnershipLetterSchema>;

export const TelegramMovedSchema = z.strictObject({
  v: z.literal(1),
  /** The account that lost its Telegram. */
  userId: z.string().regex(UUID),
  locale: Locale,
});
export type TelegramMovedPayload = z.infer<typeof TelegramMovedSchema>;

export type AccountMessage =
  | { readonly kind: 'ownership_letter'; readonly payload: OwnershipLetterPayload }
  | { readonly kind: 'telegram_moved_letter'; readonly payload: TelegramMovedPayload };

/** The message of an account notice row of kind `kind`, or null when the kind is another one or the payload does not match it. */
export function readAccountMessage(kind: string, payload: unknown): AccountMessage | null {
  if (kind === OWNERSHIP_KIND) {
    const parsed = OwnershipLetterSchema.safeParse(payload);
    return parsed.success ? { kind: 'ownership_letter', payload: parsed.data } : null;
  }
  if (kind === TELEGRAM_MOVED_KIND) {
    const parsed = TelegramMovedSchema.safeParse(payload);
    return parsed.success ? { kind: 'telegram_moved_letter', payload: parsed.data } : null;
  }
  return null;
}
