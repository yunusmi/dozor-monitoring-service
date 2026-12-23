// Settings and limits of the public status API. Everything without a product decision is a parameter here (one place, README).
import type { RateLimit } from '../../app/rate-limit.ts';
import type { SmtpSettings } from '../auth/settings.ts';
import { checkMailerShares, PROCESS_MAILER_SLOTS } from '../mail/mailer.ts';
import { type TelegramWebhookSettings, telegramSettingsFromEnv } from '../telegram/settings.ts';
import { readLinkKeys } from './links.ts';

export interface PublicSettings {
  /** STATUS_LINK_KEYS (PROVISIONAL name): keys of the mail links; null = email subscriptions answer 503. */
  readonly linkKeys: readonly Buffer[] | null;
  /**
   * STATUS_PUBLIC_URL (PROVISIONAL name): origin of the public status pages (apps/status, T-091). The links of a mail are
   * `<origin>/<slug>/subscription?confirm=<token>` and `?unsubscribe=<token>`; the page there POSTs the token to the API, so a mail
   * scanner that opens links never confirms or unsubscribes anybody. null = email subscriptions answer 503.
   */
  readonly publicUrl: string | null;
  /** SMTP_URL / MAIL_FROM of the auth settings; null = email subscriptions answer 503. */
  readonly smtp: SmtpSettings | null;
  /**
   * T-381: TELEGRAM_BOT_USERNAME of the shared bot, set only while TELEGRAM_WEBHOOK_SECRET is set too (the `/start` of the link arrives
   * on /webhook/shared). null or absent = telegram subscriptions answer 503.
   */
  readonly telegramBot?: string | null;
  /**
   * T-439: STATUS_MAIL_SLOTS / STATUS_MAIL_PER_HOUR, checked against the slots of sign-in and of channel tests (T-446,
   * `subscriptionMailLimitsFromEnv`). The
   * process always sets it (module.ts `apiModule`, also without SMTP, so a wrong value always refuses to start); absent (settings made
   * by hand, tests): SUBSCRIPTION_MAIL_LIMITS.
   */
  readonly mailLimits?: SubscriptionMailLimits;
}

export interface SubscribeLimits {
  /** POSTs (subscribe, confirm, unsubscribe) from one address (IPv6 by /64), before anything is read. */
  readonly address: RateLimit;
  /** Subscriptions asked for one email address (any page), counted by a hash of the address. */
  readonly email: RateLimit;
  /** T-381: codes used in one Telegram chat (any page), counted by a hash of the chat id; absent: SUBSCRIBE_LIMITS. */
  readonly telegramChat?: RateLimit;
  /**
   * T-381: subscriptions asked for one webhook host on ONE page, counted by a hash of the page id and the normal host name
   * (`webhookTarget`: lower case, no final dot); absent: SUBSCRIBE_LIMITS. Per page, so a flood on one page never locks out a shared
   * host (a hook service) on the others.
   */
  readonly webhookHost?: RateLimit;
  /** T-381 review I-1: the ceiling of subscriptions asked for one webhook host on all pages together (higher); absent: SUBSCRIBE_LIMITS. */
  readonly webhookHostAll?: RateLimit;
}

/** PLACEHOLDER (open, not in the spec): small, a person subscribes once. Per chat and per host: T-381 (orchestrator decision 4). */
export const SUBSCRIBE_LIMITS: Required<SubscribeLimits> = Object.freeze({
  address: Object.freeze({ limit: 20, windowMs: 3_600_000 }),
  email: Object.freeze({ limit: 3, windowMs: 3_600_000 }),
  telegramChat: Object.freeze({ limit: 5, windowMs: 3_600_000 }),
  webhookHost: Object.freeze({ limit: 10, windowMs: 3_600_000 }),
  webhookHostAll: Object.freeze({ limit: 100, windowMs: 3_600_000 }),
});

/** T-439: the share of subscription mail (confirm and manage letters) in the one mailer of the process. */
export interface SubscriptionMailLimits {
  /** Subscription letters being sent at once, out of the PROCESS_MAILER_SLOTS of the process mailer. */
  readonly slots: number;
  /** Subscription letters per hour and process (confirm and manage together), counted when a letter gets a slot or a queue place. */
  readonly perHour: number;
}

/** The most slots STATUS_MAIL_SLOTS may give subscription mail: half of the mailer. The sum with the other shares is checked on its own. */
export const MAX_SUBSCRIPTION_MAIL_SLOTS = PROCESS_MAILER_SLOTS / 2;

/**
 * The send slots of the mail of sign-in (`mailLimits.slots` of auth/settings.ts, T-434: AUTH_MAIL_UNCONFIRMED_SLOTS and
 * AUTH_MAIL_ACCOUNT_SLOTS). Given by the caller, so this file does not read the settings of auth.
 */
export interface SignInMailSlots {
  readonly unconfirmed: number;
  readonly account: number;
}

/**
 * T-446: the other shares of the process mailer besides subscription mail: sign-in, and the test letters of alerting e-mail channels
 * (`channelTest`, CHANNEL_TEST_MAIL_SLOTS of alerting/channel-test.ts). Given by the caller (module.ts `processPublicSettings`).
 */
export interface OtherMailShares extends SignInMailSlots {
  readonly channelTest: number;
}

/**
 * PLACEHOLDER (open, like the other limits; Q-72): 1 of the 8 sends, 300 letters per hour and process. T-446: the 8 sends are 2 for
 * unconfirmed addresses + 4 for accounts (T-434) + 1 here + 1 for channel tests. This share went from 2 to 1 rather than a lane of
 * sign-in, because it is the only one with a queue behind it (MAIL_QUEUE letters wait up to QUEUE_WAIT_MS for the slot), so a burst
 * is delayed by seconds, not dropped, while a sign-up code waits for nobody. The per-client, per-address and per-host limits
 * (SUBSCRIBE_LIMITS) bound one requester; this bounds all of them together. The same in every NODE_ENV: SUBSCRIBE_LIMITS.address (20 per
 * client and hour) keeps a local stand or the e2e suite far below 300, so no looser development default is needed.
 */
export const SUBSCRIPTION_MAIL_LIMITS: SubscriptionMailLimits = Object.freeze({ slots: 1, perHour: 300 });

/** The highest STATUS_MAIL_PER_HOUR accepted. */
export const MAX_SUBSCRIPTION_MAIL_PER_HOUR = 100_000;

/** A whole number from `min` to `max` (digits only), or the fallback when the variable is absent or blank. The message names the variable only. */
function wholeNumber(env: Readonly<Record<string, string | undefined>>, name: string, fallback: number, min: number, max: number): number {
  const value = env[name];
  if (value === undefined || value.trim() === '') return fallback;
  const text = value.trim();
  if (!/^\d{1,9}$/.test(text)) throw new TypeError(`${name}: a whole number from ${min} to ${max}`);
  const number = Number(text);
  if (number < min || number > max) throw new TypeError(`${name}: a whole number from ${min} to ${max}`);
  return number;
}

/**
 * STATUS_MAIL_SLOTS (1..MAX_SUBSCRIPTION_MAIL_SLOTS) and STATUS_MAIL_PER_HOUR (1..MAX_SUBSCRIPTION_MAIL_PER_HOUR), PROVISIONAL names
 * (Q-24) like the rest of this file; SUBSCRIPTION_MAIL_LIMITS otherwise. Anything else (a sign, a fraction, 0, a word) refuses to start.
 * T-439 review B1, T-446: the slots of subscription mail, of sign-in and of channel tests (`others`) together must fit in the
 * PROCESS_MAILER_SLOTS of the mailer, else the process refuses to start: a share over the mailer would make @dozor/mailer refuse the
 * mail of accounts as `busy`.
 */
export function subscriptionMailLimitsFromEnv(env: Readonly<Record<string, string | undefined>>, others: OtherMailShares): SubscriptionMailLimits {
  const limits = {
    slots: wholeNumber(env, 'STATUS_MAIL_SLOTS', SUBSCRIPTION_MAIL_LIMITS.slots, 1, MAX_SUBSCRIPTION_MAIL_SLOTS),
    perHour: wholeNumber(env, 'STATUS_MAIL_PER_HOUR', SUBSCRIPTION_MAIL_LIMITS.perHour, 1, MAX_SUBSCRIPTION_MAIL_PER_HOUR),
  };
  checkMailerShare(limits, others);
  return limits;
}

/**
 * Throws unless the slots of subscription mail, of sign-in and of channel tests, each a whole number of at least 1, together fit in the
 * mailer (NaN or a fraction never passes; mail/mailer.ts checkMailerShares). The message names the four variables, never a value.
 */
export function checkMailerShare(limits: SubscriptionMailLimits, others: OtherMailShares): void {
  checkMailerShares([
    { variable: 'STATUS_MAIL_SLOTS', slots: limits.slots },
    { variable: 'AUTH_MAIL_UNCONFIRMED_SLOTS', slots: others.unconfirmed },
    { variable: 'AUTH_MAIL_ACCOUNT_SLOTS', slots: others.account },
    { variable: 'CHANNEL_TEST_MAIL_SLOTS', slots: others.channelTest },
  ]);
}

/** Throws unless `limits` are within the bounds of subscriptionMailLimitsFromEnv (NaN, 0, fractions, too many slots: never fail open). */
export function checkSubscriptionMailLimits(limits: SubscriptionMailLimits): SubscriptionMailLimits {
  const { slots, perHour } = limits;
  if (!Number.isSafeInteger(slots) || slots < 1 || slots > MAX_SUBSCRIPTION_MAIL_SLOTS) {
    throw new TypeError(`subscription mail slots: a whole number from 1 to ${MAX_SUBSCRIPTION_MAIL_SLOTS}`);
  }
  if (!Number.isSafeInteger(perHour) || perHour < 1 || perHour > MAX_SUBSCRIPTION_MAIL_PER_HOUR) {
    throw new TypeError(`subscription mail per hour: a whole number from 1 to ${MAX_SUBSCRIPTION_MAIL_PER_HOUR}`);
  }
  return limits;
}

/** PLACEHOLDER (open): a confirmation link is valid this long. */
export const CONFIRM_TTL_SECONDS = 7 * 86_400;

/**
 * PLACEHOLDER (open, T-274, not in the spec): the most subscribers a page holds. Held: confirmed and not stopped; an unconfirmed request
 * holds no place (it takes one at its confirm). A full page refuses every subscribe request with 409 `limit_reached`, whatever the
 * address (so the answer tells nothing about who is subscribed), and refuses a confirm of a row that holds no place.
 */
export const SUBSCRIBERS_PER_PAGE = 10_000;

/** A cap is a whole number of at least 1: NaN or 0 would let everything through or nothing (module options are checked with it). */
export function subscriberCap(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError('subscribers per page: a whole number of at least 1');
  return value;
}

/**
 * The CORS answer of the public API: any origin may READ it (an embedded widget), no credentials (no cookie is ever read). Only GET
 * and HEAD (T-435, found during T-121): a POST (subscribe, confirm, unsubscribe) is never allowed cross-origin, so no other site can
 * make its visitors' browsers spread subscribe requests past the address window. Those POSTs carry JSON, which is not a "simple"
 * request, so a browser sends them only after a preflight, and the preflight is refused (edge.ts). The status app posts from its
 * server, which needs no CORS.
 */
export const CORS = Object.freeze({ allowOrigin: '*', allowMethods: 'GET, HEAD', allowHeaders: 'content-type', maxAgeSeconds: 600 });
/** The methods a cross-origin request may use (CORS.allowMethods as a list). */
export const CORS_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD']);

function origin(value: string | undefined): string | null {
  if (value === undefined || value.trim() === '') return null;
  const url = new URL(value.trim());
  const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) throw new TypeError('STATUS_PUBLIC_URL: https (http only on loopback)');
  return url.origin;
}

/** The shared bot of telegram subscriptions (T-381): its username while its webhook is open, else null (the telegram module's rules). */
export function telegramBotOf(telegram: Pick<TelegramWebhookSettings, 'botUsername' | 'sharedBotSecret'>): string | null {
  return telegram.botUsername !== null && telegram.sharedBotSecret !== null ? telegram.botUsername : null;
}

/**
 * `others`: the mail slots of sign-in and of channel tests of the same environment; with them the STATUS_MAIL_* variables are read and
 * checked whether SMTP is set or not (`mailLimits`). Without them (tests) `mailLimits` is left out.
 */
export function publicSettingsFromEnv(env: Readonly<Record<string, string | undefined>>, smtp: SmtpSettings | null, others?: OtherMailShares): PublicSettings {
  return {
    linkKeys: readLinkKeys(env['STATUS_LINK_KEYS']),
    publicUrl: origin(env['STATUS_PUBLIC_URL']),
    smtp,
    telegramBot: telegramBotOf(telegramSettingsFromEnv(env)),
    ...(others === undefined ? {} : { mailLimits: subscriptionMailLimitsFromEnv(env, others) }),
  };
}
