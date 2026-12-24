// Settings of sign-in: lifetimes, cookie names and flags, the public address of the web app, OAuth clients and the SMTP server.
// The API itself starts with DATABASE_URL and ENCRYPTION_KEY only; everything here is optional. Where operator credentials live is the
// open question Q-24, so the names of the variables below are PROVISIONAL (the same ones .env.example lists commented out):
//   PUBLIC_URL                  origin of the web app (links in mail, OAuth redirect address, QR payload); `https://` outside loopback
//   SMTP_URL, MAIL_FROM         smtp://host:port (loopback: plain, else STARTTLS) or smtps://host:port, optional user:password
//   OAUTH_GITHUB_CLIENT_ID / _SECRET, OAUTH_GOOGLE_CLIENT_ID / _SECRET
//   AUTH_MAIL_PER_CLIENT_PER_HOUR, AUTH_MAIL_PER_IPV6_BLOCK_PER_HOUR, AUTH_MAIL_OVERFLOW_PER_HOUR, AUTH_MAIL_UNCONFIRMED_PER_HOUR,
//   AUTH_MAIL_PER_ACCOUNT_PER_HOUR,
//   AUTH_MAIL_{UNCONFIRMED,ACCOUNT}_SLOTS   limits of the mail of sign-in (T-434, `MAIL_LIMITS`; larger defaults in development and
//                               test, `MAIL_LIMITS_DEVELOPMENT`)
//   AUTH_PASSWORD_CHANGES_PER_ACCOUNT_PER_HOUR, AUTH_PASSWORD_CHANGES_PER_CLIENT_PER_HOUR   successful /me password changes (T-448,
//                               `PASSWORD_CHANGE_LIMITS`; larger defaults in development and test, `PASSWORD_CHANGE_LIMITS_DEVELOPMENT`)
// Without SMTP_URL no mail is sent (codes, reset links): the API logs `auth.mail_not_configured` with the kind of mail only.
// Without the OAuth variables of a provider its sign-in answers not_found.
import type { OAUTH_PROVIDERS } from '@dozor/contracts/auth';
import { PROCESS_MAILER_SLOTS } from '../mail/shares.ts';

export type OAuthProviderName = (typeof OAUTH_PROVIDERS)[number];

export interface OAuthClientSettings {
  readonly clientId: string;
  readonly clientSecret: string;
}

export interface SmtpSettings {
  readonly host: string;
  readonly port: number;
  readonly tlsMode: 'tls' | 'starttls' | 'plain-loopback';
  readonly user: string | null;
  readonly password: string | null;
  readonly from: string;
}

export interface AuthSettings {
  /** Origin of the web app without a trailing slash, or null (no links can be built). */
  readonly publicUrl: string | null;
  /** Secure cookies (and the `__Host-` prefix). Off only for development and tests over plain HTTP. */
  readonly secureCookies: boolean;
  readonly oauth: Readonly<Partial<Record<OAuthProviderName, OAuthClientSettings>>>;
  readonly smtp: SmtpSettings | null;
  /** argon2 calls at once and waiting (T-009 review m2: a small queue, abandoned requests cannot keep argon2 busy). */
  readonly hasher: { readonly maxConcurrent: number; readonly maxQueued: number };
  /** Limits of the mail that anybody can make sign-in send (T-434, README "Mail abuse"). */
  readonly mailLimits: AuthMailLimits;
  /** Successful password changes of /me (T-448, README "Mail abuse"). */
  readonly passwordChanges: PasswordChangeLimits;
}

/**
 * Successful password changes through /me per hour (T-448): each one sends a `password_changed` letter in the account lane of the mail
 * gate, so one signed-in account alternating two passwords could otherwise fill that lane and get the letters of other accounts dropped.
 */
export interface PasswordChangeLimits {
  /** Per account id. */
  readonly perAccountPerHour: number;
  /** Per client address as the address limit of the foundation sees it (`requestAddressKey`, IPv6 by its /64). */
  readonly perClientPerHour: number;
}

/**
 * Who a mail of sign-in goes to: `unconfirmed`, an address that is not (yet) a confirmed account (codes of sign-up and resend, the
 * notice and the reset link to an unconfirmed account), or `account`, the address of a confirmed account (its reset link, the notice of
 * a sign-up with it, the notices after a proven step). The first has one budget per process, the second a cap per account (T-434
 * review B1: a shared budget of accounts could be drained by a few addresses of the attacker), and each has send slots of its own.
 */
export type MailAudience = 'unconfirmed' | 'account';

export interface AuthMailLimits {
  /** Sign-up, verify-email resend and password forgot together, per client address (IPv6 by its /64) and hour. */
  readonly perClientPerHour: number;
  /** The same requests per IPv6 /48 (every /64 inside it together) and hour; IPv4 has no coarser window (T-434 review I4). */
  readonly perIpv6BlockPerHour: number;
  /** While a table of those windows is full (100 000 live keys), all NEW clients together per hour (mail-gate.ts `ClientMailWindows`). */
  readonly overflowPerHour: number;
  /** Mails to unconfirmed addresses per hour and process, counted when the mail is decided (before a code or link is made). */
  readonly unconfirmedPerHour: number;
  /**
   * Mails to one confirmed account (by its id) per hour that anybody can trigger, for each kind on its own: the reset link, and the notice
   * of a sign-up with its address (sign-ups cannot use up the reset links).
   */
  readonly perAccountPerHour: number;
  /** Sends of each audience at once, out of the slots of the process mailer (modules/mail): together at most PROCESS_MAILER_SLOTS. */
  readonly slots: Readonly<Record<MailAudience, number>>;
}

/**
 * The concurrent sends of the one mailer of the process, defined once in modules/mail/shares.ts (T-446, T-450) and re-exported here. The
 * slots of the two audiences together stay within it, so the mail of unconfirmed addresses never holds a slot the mail of accounts could
 * use. Status page subscription mail (modules/public, STATUS_MAIL_SLOTS) and alerting channel-test e-mail (CHANNEL_TEST_MAIL_SLOTS) have
 * shares of their own of the same mailer; the public and alerting modules refuse to start when the four shares together exceed the
 * mailer (mail/shares.ts checkProcessMailerShares, T-439/T-446), so with the defaults (2 + 4 + 1 + 1 = 8) neither other sender can make
 * the mailer refuse a code or a reset link as `busy`.
 */
export { PROCESS_MAILER_SLOTS };

/**
 * Safe defaults (Q-72 open, like the other limits: the owner confirms the numbers). About 10 mail-making requests per client per hour,
 * 100 per IPv6 /48, 1000 for all new clients together while a table is full; 200 mails per hour and process to unconfirmed addresses
 * (the reputation of the sender domain carries on-call mail too); 5 reset links and 5 notices per hour to one confirmed account. Two
 * send slots for unconfirmed addresses, four for accounts.
 */
export const MAIL_LIMITS: AuthMailLimits = {
  perClientPerHour: 10,
  perIpv6BlockPerHour: 100,
  overflowPerHour: 1000,
  unconfirmedPerHour: 200,
  perAccountPerHour: 5,
  slots: { unconfirmed: 2, account: 4 },
};

/**
 * The defaults of a development or test process (NODE_ENV development or test, the same rule as `secureCookies`): local stands and the
 * e2e suite sign up many accounts from one address within an hour. Explicit variables win in every mode.
 */
export const MAIL_LIMITS_DEVELOPMENT: AuthMailLimits = {
  perClientPerHour: 10_000,
  perIpv6BlockPerHour: 100_000,
  overflowPerHour: 100_000,
  unconfirmedPerHour: 100_000,
  perAccountPerHour: 1_000,
  slots: MAIL_LIMITS.slots,
};

/** PLACEHOLDER numbers (Q-72 open): 5 successful password changes per account and 20 per client address per hour. */
export const PASSWORD_CHANGE_LIMITS: PasswordChangeLimits = { perAccountPerHour: 5, perClientPerHour: 20 };

/** The defaults of a development or test process (the rule of `MAIL_LIMITS_DEVELOPMENT`); explicit variables win in every mode. */
export const PASSWORD_CHANGE_LIMITS_DEVELOPMENT: PasswordChangeLimits = { perAccountPerHour: 1_000, perClientPerHour: 10_000 };

/** Lifetimes and limits. Values without a product decision are parameters here (one place). */
export const AUTH_LIMITS = {
  /** Web session without "remember": idle timeout and absolute lifetime. */
  webIdleMs: 12 * 3_600_000,
  webAbsoluteMs: 7 * 86_400_000,
  /** "Remember for 30 days" (O1): absolute lifetime, also the idle timeout. */
  webRememberMs: 30 * 86_400_000,
  /** Mobile: the access token, the refresh token, and the session (extended by every refresh). */
  accessTokenMs: 15 * 60_000,
  refreshTokenMs: 30 * 86_400_000,
  /** last_seen_at (and the idle expiry) is written at most this often per session. */
  touchEveryMs: 5 * 60_000,
  /** BUSINESS_LOGIC 1: 5 failed tries, then 15 minutes of lock (password and second factor alike). */
  maxFailures: 5,
  lockMs: 15 * 60_000,
  failureWindowMs: 15 * 60_000,
  /** Email code: lifetime, tries, and the pause between two sends to one address (BUSINESS_LOGIC 1: resend after 60 s). */
  emailCodeMs: 15 * 60_000,
  emailCodeTries: 5,
  mailCooldownMs: 60_000,
  passwordResetMs: 60 * 60_000,
  /** Proof of the first factor between login and /auth/mfa. */
  mfaTicketMs: 5 * 60_000,
  /** Pairing code of the mobile app: single use, at least 5 minutes (T-066 review). */
  pairingMs: 10 * 60_000,
  /** OAuth state cookie. */
  oauthStateMs: 10 * 60_000,
  /** BUSINESS_LOGIC 1 says 10 backup codes (Q-08 asks 10 or 8). */
  backupCodes: 10,
} as const;

export const TOTP = { digits: 6, periodSeconds: 30, window: 1, issuer: 'Dozor' } as const;

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export class AuthSettingsError extends Error {
  override readonly name = 'AuthSettingsError';
}

function publicUrlOf(value: string | undefined): string | null {
  if (value === undefined || value.trim() === '') return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new AuthSettingsError('PUBLIC_URL: not a URL');
  }
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '' || url.username !== '' || url.password !== '') {
    throw new AuthSettingsError('PUBLIC_URL: an origin only (scheme, host, port)');
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) {
    throw new AuthSettingsError('PUBLIC_URL: https, or http on a loopback host');
  }
  return url.origin;
}

function smtpOf(env: Readonly<Record<string, string | undefined>>): SmtpSettings | null {
  const value = env['SMTP_URL'];
  if (value === undefined || value.trim() === '') return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new AuthSettingsError('SMTP_URL: not a URL');
  }
  if (url.protocol !== 'smtp:' && url.protocol !== 'smtps:') throw new AuthSettingsError('SMTP_URL: smtp:// or smtps://');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const port = url.port === '' ? (url.protocol === 'smtps:' ? 465 : 587) : Number(url.port);
  const tlsMode = url.protocol === 'smtps:' ? 'tls' : LOOPBACK.has(host) || host.startsWith('127.') ? 'plain-loopback' : 'starttls';
  const from = (env['MAIL_FROM'] ?? '').trim() || 'no-reply@dozor.run';
  return {
    host,
    port,
    tlsMode,
    user: url.username === '' ? null : decodeURIComponent(url.username),
    password: url.password === '' ? null : decodeURIComponent(url.password),
    from,
  };
}

function oauthOf(env: Readonly<Record<string, string | undefined>>): AuthSettings['oauth'] {
  const out: Partial<Record<OAuthProviderName, OAuthClientSettings>> = {};
  for (const provider of ['github', 'google'] as const) {
    const prefix = `OAUTH_${provider.toUpperCase()}_`;
    const clientId = (env[`${prefix}CLIENT_ID`] ?? '').trim();
    const clientSecret = (env[`${prefix}CLIENT_SECRET`] ?? '').trim();
    if (clientId === '' && clientSecret === '') continue;
    if (clientId === '' || clientSecret === '') throw new AuthSettingsError(`${prefix}CLIENT_ID and ${prefix}CLIENT_SECRET go together`);
    out[provider] = { clientId, clientSecret };
  }
  return out;
}

/** A whole number from `min` to `max`, or the fallback when the variable is absent or empty. */
function wholeNumber(env: Readonly<Record<string, string | undefined>>, name: string, fallback: number, min: number, max: number): number {
  const value = env[name];
  if (value === undefined || value.trim() === '') return fallback;
  const text = value.trim();
  if (!/^\d{1,9}$/.test(text) || Number(text) < min || Number(text) > max) throw new AuthSettingsError(`${name}: not a whole number from ${min} to ${max}`);
  return Number(text);
}

/**
 * AUTH_MAIL_PER_CLIENT_PER_HOUR, AUTH_MAIL_PER_IPV6_BLOCK_PER_HOUR, AUTH_MAIL_OVERFLOW_PER_HOUR, AUTH_MAIL_UNCONFIRMED_PER_HOUR,
 * AUTH_MAIL_PER_ACCOUNT_PER_HOUR, AUTH_MAIL_UNCONFIRMED_SLOTS and AUTH_MAIL_ACCOUNT_SLOTS (PROVISIONAL names like the rest of this file); the defaults of the mode
 * otherwise.
 */
function mailLimitsOf(env: Readonly<Record<string, string | undefined>>, development: boolean): AuthMailLimits {
  const base = development ? MAIL_LIMITS_DEVELOPMENT : MAIL_LIMITS;
  const slots = {
    unconfirmed: wholeNumber(env, 'AUTH_MAIL_UNCONFIRMED_SLOTS', base.slots.unconfirmed, 1, PROCESS_MAILER_SLOTS - 1),
    account: wholeNumber(env, 'AUTH_MAIL_ACCOUNT_SLOTS', base.slots.account, 1, PROCESS_MAILER_SLOTS - 1),
  };
  if (slots.unconfirmed + slots.account > PROCESS_MAILER_SLOTS) {
    throw new AuthSettingsError(`AUTH_MAIL_UNCONFIRMED_SLOTS and AUTH_MAIL_ACCOUNT_SLOTS: together at most ${PROCESS_MAILER_SLOTS}, the sends of the mailer`);
  }
  return {
    perClientPerHour: wholeNumber(env, 'AUTH_MAIL_PER_CLIENT_PER_HOUR', base.perClientPerHour, 1, 1_000_000),
    perIpv6BlockPerHour: wholeNumber(env, 'AUTH_MAIL_PER_IPV6_BLOCK_PER_HOUR', base.perIpv6BlockPerHour, 1, 1_000_000),
    overflowPerHour: wholeNumber(env, 'AUTH_MAIL_OVERFLOW_PER_HOUR', base.overflowPerHour, 1, 1_000_000),
    unconfirmedPerHour: wholeNumber(env, 'AUTH_MAIL_UNCONFIRMED_PER_HOUR', base.unconfirmedPerHour, 1, 1_000_000),
    perAccountPerHour: wholeNumber(env, 'AUTH_MAIL_PER_ACCOUNT_PER_HOUR', base.perAccountPerHour, 1, 1_000),
    slots,
  };
}

/** AUTH_PASSWORD_CHANGES_PER_ACCOUNT_PER_HOUR and AUTH_PASSWORD_CHANGES_PER_CLIENT_PER_HOUR (PROVISIONAL names); the defaults of the mode otherwise. */
function passwordChangesOf(env: Readonly<Record<string, string | undefined>>, development: boolean): PasswordChangeLimits {
  const base = development ? PASSWORD_CHANGE_LIMITS_DEVELOPMENT : PASSWORD_CHANGE_LIMITS;
  return {
    perAccountPerHour: wholeNumber(env, 'AUTH_PASSWORD_CHANGES_PER_ACCOUNT_PER_HOUR', base.perAccountPerHour, 1, 1_000_000),
    perClientPerHour: wholeNumber(env, 'AUTH_PASSWORD_CHANGES_PER_CLIENT_PER_HOUR', base.perClientPerHour, 1, 1_000_000),
  };
}

/** Reads only the variables named at the top, in `mailLimitsOf` and in `passwordChangesOf`. Messages name the variable, never its value. */
export function authSettingsFromEnv(env: Readonly<Record<string, string | undefined>>): AuthSettings {
  const publicUrl = publicUrlOf(env['PUBLIC_URL']);
  const mode = env['NODE_ENV'];
  const development = mode === 'development' || mode === 'test';
  // Secure unless this is plainly a development or test process, or the web app itself is served over plain HTTP on loopback.
  const plainHttp = publicUrl !== null && publicUrl.startsWith('http:');
  const secureCookies = !(development || plainHttp);
  const oauth = oauthOf(env);
  if (Object.keys(oauth).length > 0 && publicUrl === null) throw new AuthSettingsError('OAuth needs PUBLIC_URL for the redirect address');
  return {
    publicUrl,
    secureCookies,
    oauth,
    smtp: smtpOf(env),
    hasher: { maxConcurrent: 2, maxQueued: 8 },
    mailLimits: mailLimitsOf(env, development),
    passwordChanges: passwordChangesOf(env, development),
  };
}
