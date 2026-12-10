// Payload of the outbox rows of kind `invite_email` (T-251): the letter of an invite, written by the API in the transaction that creates or
// resends the invite (apps/api/src/modules/orgs/invite-delivery.ts `invitePayload`; apps/api/src/modules/orgs/orgs.test.ts pins both).
//
//   {v: 1, inviteId, locale, token}
//
// `token` is the base64 of the @dozor/crypto envelope (purpose invite-token, bound to the company and the invite) of the invite token. The
// address, the company name and the expiry are read when the letter is sent. The CHECK outbox_invite_check of migration 0004-03 holds the
// same shape, so a row with anything else (an address, a link) is never written. A row that does not match fails at once (never retried,
// never logged). No payload is ever logged.
import { z } from 'zod';

export const INVITE_KIND = 'invite_email';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The same pattern as the CHECK of 0004-03: an envelope of a token is about 118 bytes, 160 characters. */
const BASE64 = /^[A-Za-z0-9+/]{1,254}={0,2}$/;

export const InviteLetterSchema = z.strictObject({
  v: z.literal(1),
  inviteId: z.string().regex(UUID),
  /** The language of the sender (the invited person has no account yet). */
  locale: z.enum(['ru', 'en']),
  token: z.string().regex(BASE64),
});
export type InviteLetterPayload = z.infer<typeof InviteLetterSchema>;

export interface InviteMessage {
  readonly kind: 'invite_letter';
  readonly payload: InviteLetterPayload;
}

/** The message of an `invite_email` row, or null when the payload is not one. */
export function readInviteMessage(payload: unknown): InviteMessage | null {
  const parsed = InviteLetterSchema.safeParse(payload);
  return parsed.success ? { kind: 'invite_letter', payload: parsed.data } : null;
}
