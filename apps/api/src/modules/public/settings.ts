// Settings and limits of the public status API. Everything without a product decision is a parameter here (one place, README).
import type { RateLimit } from '../../app/rate-limit.ts';
import type { SmtpSettings } from '../auth/settings.ts';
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

export function publicSettingsFromEnv(env: Readonly<Record<string, string | undefined>>, smtp: SmtpSettings | null): PublicSettings {
  return {
    linkKeys: readLinkKeys(env['STATUS_LINK_KEYS']),
    publicUrl: origin(env['STATUS_PUBLIC_URL']),
    smtp,
    telegramBot: telegramBotOf(telegramSettingsFromEnv(env)),
  };
}
