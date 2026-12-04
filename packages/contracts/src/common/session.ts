import { z } from 'zod';
import { Email, IanaTimeZone, Locale, Uuid, text } from './primitives.ts';

/** The signed-in user as returned by every call that starts a session. */
export const SessionUser = z.object({
  id: Uuid,
  email: Email,
  name: text(120).nullable(),
  locale: Locale,
  timezone: IanaTimeZone,
});

/** Mobile clients get tokens in the body; the web client gets a cookie and no tokens. */
export const MobileTokens = z.object({
  access_token: text(4096, 1),
  refresh_token: text(4096, 1),
  expires_in: z.int().min(1).max(31_536_000),
});

export const SessionResponse = z.object({ user: SessionUser, tokens: MobileTokens.optional() });

export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 256;
/** New password: at least 12 characters (BUSINESS_LOGIC 1). The leaked-password and "not the email" checks are the server's. */
export const NewPassword = text(PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH);
/** Existing password at login: not length-checked beyond the bound, so an old account is not locked out by a rule change. */
export const LoginPassword = text(PASSWORD_MAX_LENGTH, 1);
export const BackupCode = text(32, 6);
