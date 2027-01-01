// `POST /channels/{id}/test`: one test message, sent from the API outside the transaction of the request (app/probe-steps.ts, T-202:
// step 1 reads the channel and its secret, step 2 sends with no transaction and no connection held, settle `none`). The answer is
// `{ok, error}`: `ok: false` is a failed delivery, not a failed request (web G4). `error` is one fixed sentence of this file, never a
// text, an address or a status of the target.
//
// What a test does per type (INTERIM, see README.md):
//  - webhook: one POST, SSRF-safe with the HTTP checker of @dozor/checkers (public addresses only, https on the ports of
//    NOTIFIER_WEBHOOK_PORTS like the worker's deliveries, T-450 webhook-ports.ts; any port by default), no redirects, the name
//    resolved through the public resolvers of the cloud, never the resolver of the API machine, and checked on every DNS answer,
//    Dozor's own addresses refused: CLOUD_PROBE_RESOLVERS, CLOUD_PROBE_DENY_CIDRS, T-203/T-355), headers `X-Dozor-Event: test`, `X-Dozor-Delivery: dozor-test-<uuid>` and, with a secret, the
//    signature of the worker's scheme over an EMPTY body (the checker sends no body). 2xx is ok.
//  - telegram (T-333): a company bot gets its webhook registered (TelegramBots, telegram.ts); a registration that fails answers why
//    (`telegramRegisterError`: the token refused, Telegram unreachable); then the bot sends the fixed TELEGRAM_TEST_TEXT to the saved
//    chat (telegram.ts sendTelegramTest). The shared Dozor bot sends nothing (T-372: TEST_ERRORS.sharedBot or chatUnconfirmed).
//  - email (T-333): only to the addresses of the channel that are the verified sign-in email of a current member (memberSignInAddresses,
//    read in step 1), with EMAIL_TEST_TEXT and an optional event preview through the SMTP mailer of the process, once per channel per TEST_COOLDOWN.cooldownMs,
//    holding at most CHANNEL_TEST_MAIL_SLOTS sends of that mailer for all tests of the process together (T-446, CHANNEL_TEST_MAIL).
//    T-492: with PUBLIC_URL the mail has the HTML part of a real alert mail of a built-in text (the Dozor layout, T-485,
//    testMailHtml); without it, plain text only, as before.
//  - push (T-333): an outbox row of source `channel_test` written in step 1 (queuePushTest); the worker sends it to the caller's own
//    phones (apps/worker/src/notifier/channel-test). `ok: true` means the test was queued.
import { randomUUID } from 'node:crypto';
import { renderTemplate, SAMPLE_CONTEXT, webhookCanonicalString } from '@dozor/core/notify';
import { signWebhook } from '@dozor/crypto/hmac';
import type { Secret as Hidden } from '@dozor/crypto/redact';
import {
  cloudDnsTransport,
  createNetworkPolicy,
  type Dialer,
  type DnsTransport,
  type HttpCheckOptions,
  MAX_HEADER_CHARS,
  nodeDialer,
  nodeDnsTransport,
  type ProbeEnv,
  runHttpCheck,
  systemClock,
} from '@dozor/checkers/cloud';
import { type MailContent, renderMail, textParts, textToHtml } from '@dozor/mailer/layout';
import type { ProbeCaps } from '../../app/index.ts';
import { authSettingsFromEnv } from '../auth/settings.ts';
import { cloudProbeSettings } from '../checks/probe.ts';
import type { SmtpTransport } from '../mail/mailer.ts';
import { CHANNEL_TEST_MAIL_SHARE } from '../mail/shares.ts';
import type { Tenant } from './store.ts';
import { type RegisterFailure, type RegisterResult, type SendFailure, sendTelegramTest, type TelegramChat, type TelegramSendOptions } from './telegram.ts';
import { WEBHOOK_PORTS_DEFAULT, webhookPortsFromEnv, webhookRefusal } from './webhook-ports.ts';

/** A company bot and the chat of its channel (telegram.ts telegramChatOf); the token is read in step 1. */
export interface TelegramBotTarget {
  readonly token: Hidden<string>;
  readonly chat: TelegramChat;
}

export type TestRequest =
  | { readonly type: 'webhook'; readonly url: string; readonly secret: Hidden<string> | null }
  /** A company bot only: the shared bot never gets here (the controller answers sharedBot or chatUnconfirmed without a request). */
  /**
   * `register`: the setWebhook of the bot (telegram.ts TelegramBots.register), run by the tester after the cooldown is claimed and before
   * the message, so a looped test reaches Telegram at most once per cooldown; null without a registrar (the message is still sent).
   */
  | {
      readonly type: 'telegram';
      readonly channelId: string;
      readonly bot: TelegramBotTarget;
      readonly register: ((signal: AbortSignal) => Promise<RegisterResult>) | null;
    }
  /**
   * `to`: the addresses of the channel that are the verified sign-in email of a current member (memberSignInAddresses, step 1);
   * `skipped`: the channel has other addresses, which get no test.
   */
  | { readonly type: 'email'; readonly channelId: string; readonly to: readonly string[]; readonly skipped: boolean; readonly preview?: string }
  /** A push test is an outbox row written in step 1 (queuePushTest); the tester itself sends none. */
  | { readonly type: 'push'; readonly channelId: string };

export interface TestResult {
  readonly ok: boolean;
  readonly error: string | null;
}

export interface ChannelTester {
  /** Must end within its own time-out and stop when `signal` aborts. Never throws for a failure of the target. */
  test(request: TestRequest, signal: AbortSignal): Promise<TestResult>;
}

/** PLACEHOLDER (not in the spec, BUSINESS_LOGIC 13 asks for a rate limit of test requests): one test per caller at once. */
export const TEST_TIMEOUT_MS = 10_000;
export const TEST_CAPS: ProbeCaps = Object.freeze({ name: 'channels.test', perProcess: 4, perCompany: 2, perCaller: 1, timeoutMs: TEST_TIMEOUT_MS + 1_000 });

export const TEST_ERRORS = Object.freeze({
  /**
   * The refusal of a webhook address with the default NOTIFIER_WEBHOOK_PORTS (any port). A tester answers `webhookRefusal` of ITS
   * ports, which names them (exactly 443: the sentence of before T-450).
   */
  refused: webhookRefusal(WEBHOOK_PORTS_DEFAULT),
  unreachable: 'the webhook did not answer',
  status: 'the webhook answered with a status other than 2xx',
  unsupported: 'a test of this channel type is not available yet',
  /** T-372: the chat of a channel on the shared Dozor bot is confirmed; the API holds no token of that bot and sends no test. */
  sharedBot: 'the shared Dozor bot sends no test message: the chat of the channel is confirmed and its alerts go there',
  /** T-372 (Q-114): no code of the channel was posted in its chat yet, so the shared Dozor bot writes nothing to it. */
  chatUnconfirmed: 'the chat of the channel is not confirmed: post the confirmation code of the channel in the chat',
  timedOut: 'the test took too long',
  secret: 'the secret of the channel cannot be used',
  /** A company bot: Telegram answered setWebhook with a refusal (4xx, `ok: false`), or the token is not of the BotFather form. */
  botRefused: 'Telegram refused the bot token of the channel: check the token in its secret',
  /** A company bot: Telegram did not answer setWebhook, answered 5xx, or the connection failed. */
  botUnreachable: 'Telegram could not be reached to register the webhook of the bot',
  /** The chat id or topic of the channel is not of the form Telegram takes (telegram.ts telegramChatOf). */
  chatMalformed: 'the chat of the channel is not a Telegram chat id or @username',
  /** sendMessage answered 400 or 403: no such chat, or the bot is not a member of it. */
  chatRefused: 'Telegram refused the message: check the chat id and that the bot is in the chat',
  /** sendMessage answered 429. */
  telegramBusy: 'Telegram asked to wait before the next message: try again later',
  /** sendMessage did not answer, answered 5xx, or the connection failed. */
  telegramUnreachable: 'Telegram could not be reached to send the test message',
  /** No SMTP_URL on this server (mail/mailer.ts SMTP_MAILER is null). */
  mailOff: 'mail is not configured on this server',
  /** None of the addresses is the verified sign-in email of a member of the company: nothing is sent. */
  emailNoMember: 'a test goes only to addresses that are the verified sign-in email of a member of the company: this channel has none',
  /** The members' addresses got the test, the others did not. */
  emailSomeSkipped: 'the test went only to the addresses that are the verified sign-in email of a member; the other addresses got none',
  /** The per-channel cooldown of TEST_COOLDOWN (email, telegram) or PUSH_TEST (per channel and caller) has not run out. */
  cooldown: 'a test of this channel was sent a moment ago: wait a minute before the next one',
  /** The mail server refused the test or did not answer for at least one address. */
  mailFailed: 'the mail server did not accept the test',
  /** T-446: every send of the share of channel tests (CHANNEL_TEST_MAIL_SLOTS) stayed taken by other tests for the time of this one. */
  mailBusy: 'other test letters are being sent right now: try again later',
  /** The caller has no iOS or Android device with the Dozor app (devices of the caller). */
  pushNoDevice: 'a push test goes to your own phones: sign in to the Dozor app on a phone first',
});

/** The answer of a company bot's test whose webhook was not registered (telegram.ts RegisterResult): the reason, never the token. */
export function telegramRegisterError(reason: RegisterFailure): TestResult {
  switch (reason) {
    case 'refused':
      return { ok: false, error: TEST_ERRORS.botRefused };
    case 'unreachable':
      return { ok: false, error: TEST_ERRORS.botUnreachable };
    case 'not_configured':
      // the registrar of this server registers nothing (telegram.ts pendingTelegramBots): a test of a company bot is not available here
      return { ok: false, error: TEST_ERRORS.unsupported };
    default:
      // a reason this file does not know: still a failed test, never `ok`
      return { ok: false, error: TEST_ERRORS.botUnreachable };
  }
}

/** The answer of a company bot's test message that was not sent (telegram.ts SendResult): the reason, never the token or the chat. */
export function telegramSendError(reason: SendFailure): TestResult {
  switch (reason) {
    case 'token_refused':
      return { ok: false, error: TEST_ERRORS.botRefused };
    case 'chat_refused':
      return { ok: false, error: TEST_ERRORS.chatRefused };
    case 'rate_limited':
      return { ok: false, error: TEST_ERRORS.telegramBusy };
    default:
      return { ok: false, error: TEST_ERRORS.telegramUnreachable };
  }
}

/**
 * PARAMETER (not in the spec; BUSINESS_LOGIC 12 asks for a rate limit of test requests): one email or Telegram test per channel a minute,
 * in the memory of this process like every limit of the API (app/rate-limit.ts, Q-72): with N API processes a channel gets up to N tests
 * a minute. Telegram: the company bot also sends the real alerts of the worker, so a looped test must not run into the flood limits of
 * Telegram (setWebhook and sendMessage both count). Email: at most 20 addresses (contracts EmailConfig), sent one after the other (the
 * process mailer is shared with the sign-in mail).
 */
export const TEST_COOLDOWN = Object.freeze({ cooldownMs: 60_000, maxCooldowns: 10_000 });

/**
 * T-446 PLACEHOLDER (open, like the other limits; Q-72): the share of channel tests in the one mailer of the process (mail/shares.ts
 * CHANNEL_TEST_MAIL_SHARE, read by `channelTestMailSlotsFromEnv` there since T-450): at most `slots` test letters are being sent at
 * once (CHANNEL_TEST_MAIL_SLOTS, 1..maxSlots). The letters of one test go one after the other, so a test holds one send from its first
 * letter to its last. 1 of the 8 sends: 2 unconfirmed + 4 account (sign-in, T-434) + 1 status pages (T-439) + 1 here, so the mailer
 * never refuses a code or a reset link as `busy` because of tests. A test without a free send waits for one within its own
 * TEST_TIMEOUT_MS, in a list of at most `maxWaiting` (TEST_CAPS.perProcess 4 slots x the 4 channels a test-all slot tests at once,
 * channels-test-all.ts TEST_ALL), so the e-mail channels of one test-all take turns instead of failing at once; a test still without
 * one answers TEST_ERRORS.mailBusy and has sent nothing (its cooldown is not taken).
 */
export const CHANNEL_TEST_MAIL = Object.freeze({ ...CHANNEL_TEST_MAIL_SHARE, maxWaiting: 16 });

interface ShareWaiter {
  readonly grant: () => void;
}

/**
 * The sends of channel-test mail: at most `slots` taken at once, the rest wait in a bounded list in the order they came. A send passes
 * from the one that releases it straight to the first waiter, so a newcomer never overtakes the list.
 */
export class TestMailShare {
  readonly #slots: number;
  readonly #maxWaiting: number;
  readonly #waiting: ShareWaiter[] = [];
  #taken = 0;

  constructor(slots: number, maxWaiting: number = CHANNEL_TEST_MAIL.maxWaiting) {
    if (!Number.isSafeInteger(slots) || slots < 1) throw new RangeError('channel test mail slots: a whole number of at least 1');
    if (!Number.isSafeInteger(maxWaiting) || maxWaiting < 0) throw new RangeError('channel test mail waiting: a whole number of at least 0');
    this.#slots = slots;
    this.#maxWaiting = maxWaiting;
  }

  /** Sends taken now (tests). */
  get taken(): number {
    return this.#taken;
  }

  /** Tests waiting for a send (tests). */
  get waiting(): number {
    return this.#waiting.length;
  }

  /**
   * A release (idempotent) once a send is free, or null: `signal` aborted before one was, or the list of waiters is full. A waiter
   * whose signal aborts leaves the list at once.
   */
  take(signal: AbortSignal): Promise<(() => void) | null> {
    if (signal.aborted) return Promise.resolve(null);
    if (this.#taken < this.#slots) {
      this.#taken += 1;
      return Promise.resolve(this.#release());
    }
    if (this.#waiting.length >= this.#maxWaiting) return Promise.resolve(null);
    return new Promise((resolve) => {
      const waiter: ShareWaiter = {
        grant: () => {
          signal.removeEventListener('abort', onAbort);
          resolve(this.#release());
        },
      };
      const onAbort = (): void => {
        const at = this.#waiting.indexOf(waiter);
        if (at >= 0) this.#waiting.splice(at, 1);
        resolve(null);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.#waiting.push(waiter);
    });
  }

  #release(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.#waiting.shift();
      if (next === undefined) this.#taken -= 1;
      else next.grant();
    };
  }
}

/** The plain text and subject: fixed, Russian like every company channel (DECISIONS T-264), nothing of the company, the channel or the caller. */
export const EMAIL_TEST_TEXT = Object.freeze({
  subject: 'Dozor: тестовое письмо',
  text: 'Это тестовое письмо канала уведомлений Dozor. Если вы его получили, канал работает.\n\nВаш адрес указан в канале уведомлений компании, в которой вы состоите.\n',
});

/** Render the event on the same fictitious incident as the editor. A missing default (digest) cannot be previewed. */
export function renderTestPreview(source: string): string | null {
  const result = renderTemplate(source, SAMPLE_CONTEXT, { channel: 'email', timeZone: 'UTC', limit: 20_000, maxValueLength: 300 });
  return result.ok && result.problems.length === 0 && result.text.trim() !== '' ? result.text : null;
}

/** The body limit of the process mailer (mail/mailer.ts maxBodyBytes), as for the HTML of sign-in and subscription mail. */
const MAX_HTML_BYTES = 100_000;

/**
 * T-492, T-557: the HTML part of the test mail in the one layout of every mail (renderMail of @dozor/mailer, design_handoffs/dozor-next
 * mails/): the mark, the heading, the paragraphs of the text, and the rendered template of the chosen event under them (the way a real
 * alert carries a tenant template), so the test shows what an alert looks like. Without an event, undefined without a usable origin:
 * the mail is plain text only. With an event and no usable origin, the text and the preview go as bare HTML, as before.
 */
export function testMailHtml(brandOrigin: string | null, preview?: string): string | undefined {
  const content: MailContent = {
    lang: 'ru',
    subject: EMAIL_TEST_TEXT.subject,
    preheader: 'Если вы его получили, канал работает',
    heading: 'Тестовое письмо',
    lead: textParts(EMAIL_TEST_TEXT.text).lead,
    // only core-rendered HTML (renderTestPreview) goes in as it is
    ...(preview === undefined ? {} : { bodyHtml: preview }),
  };
  const html = renderMail(content, { origin: brandOrigin, maxBytes: MAX_HTML_BYTES });
  if (html !== null) return html;
  // The test notice stays visible even without the layout.
  return preview === undefined ? undefined : textToHtml(EMAIL_TEST_TEXT.text) + preview;
}

/**
 * One claim per key until `cooldownMs` has passed, on a monotonic clock (a wall clock set back would lock a channel out). Bounded: the
 * claims are kept in the order they were made, expired ones are dropped from the front; with `max` live claims a new key is refused
 * (fails closed), never an old one forgotten early. A clock that gives no finite number refuses too.
 */
export class TestCooldown {
  readonly #until = new Map<string, number>();
  readonly #ms: number;
  readonly #max: number;
  readonly #now: () => number;

  constructor(cooldownMs: number, options: { readonly max?: number; readonly now?: () => number } = {}) {
    const max = options.max ?? TEST_COOLDOWN.maxCooldowns;
    if (!Number.isSafeInteger(cooldownMs) || cooldownMs < 1) throw new RangeError('cooldownMs must be a positive integer');
    if (!Number.isSafeInteger(max) || max < 1) throw new RangeError('max must be a positive integer');
    this.#ms = cooldownMs;
    this.#max = max;
    this.#now = options.now ?? (() => performance.now());
  }

  /** true: the key may run now and is claimed for the cooldown; false: claimed less than the cooldown ago (or no room, or no clock). */
  claim(key: string): boolean {
    const now = this.#now();
    if (!Number.isFinite(now)) return false;
    for (const [held, until] of this.#until) {
      if (until > now) break;
      this.#until.delete(held);
    }
    const until = this.#until.get(key);
    if (until !== undefined && until > now) return false;
    if (this.#until.size >= this.#max) return false;
    // a key claimed again goes to the end, so the map stays in the order of expiry (one cooldown for every key)
    this.#until.delete(key);
    this.#until.set(key, now + this.#ms);
    return true;
  }
}

/** The addresses of an email channel config (contracts EmailConfig), lower-cased and without repeats; null when it is not that shape. */
export function channelAddresses(config: unknown): string[] | null {
  const list: unknown = typeof config === 'object' && config !== null ? Reflect.get(config, 'addresses') : undefined;
  if (!Array.isArray(list) || list.length === 0 || list.length > 20) return null;
  const out = new Set<string>();
  for (const value of list) {
    if (typeof value !== 'string' || value.length < 3 || value.length > 254) return null;
    out.add(value.toLowerCase());
  }
  return [...out];
}

/**
 * Step 1 of an email test, in the transaction of the request: the addresses of the channel that are, compared without case (users.email is
 * citext), the verified sign-in email (users.email_verified_at set) of a current member of the company. `to` holds the address as the
 * account stores it, sorted; `skipped` tells whether the channel had other addresses. null: the config is not an email config.
 * A channel address that is not such an email never gets a test: an admin may save any address, but a test must not become a way to
 * mail strangers (T-333).
 */
export async function memberSignInAddresses(t: Tenant, config: unknown): Promise<{ readonly to: string[]; readonly skipped: boolean } | null> {
  const addresses = channelAddresses(config);
  if (addresses === null) return null;
  const rows = await t.query(
    `SELECT u.email::text AS email FROM memberships m JOIN users u ON u.id = m.user_id
      WHERE m.org_id = $1 AND u.email_verified_at IS NOT NULL AND lower(u.email::text) = ANY($2::text[])
      ORDER BY 1 LIMIT 20`,
    [t.orgId, addresses],
  );
  const to = rows.flatMap((row) => {
    const email: unknown = row['email'];
    return typeof email === 'string' && addresses.includes(email.toLowerCase()) ? [email] : [];
  });
  return { to, skipped: to.length < addresses.length };
}

/**
 * PARAMETER (not in the spec): a push test of one caller on one channel once a minute; the cooldown is read from the outbox (the newest
 * `scanRows` rows of the company, so the read is bounded whatever the size of the outbox: a company that wrote more rows than that within
 * the minute may get one test more, to the caller's own phones). A test row has `maxAttempts` attempts within the outbox expiry.
 */
export const PUSH_TEST = Object.freeze({ cooldownMs: 60_000, scanRows: 1_000, maxAttempts: 3 });

/** The payload of a push test row (worker notifier/channel-test/payload.ts ChannelTestSchema; channel-test.test.ts pins both). */
export function pushTestPayload(channelId: string, userId: string): { v: 1; source: 'channel_test'; channel: 'push'; channelId: string; userId: string } {
  return { v: 1, source: 'channel_test', channel: 'push', channelId: channelId.toLowerCase(), userId: userId.toLowerCase() };
}

/**
 * Step 1 of a push test, in the transaction of the request: one outbox row (kind notify, source channel_test) the worker sends to the
 * iOS and Android devices of the CALLER (a push channel has no address; the caller's own phones are the only target a test may reach).
 * Locks: the company row FOR KEY SHARE (the outbox row references it), then the channel FOR NO KEY UPDATE, so two tests of one channel
 * are serialised and the second sees the first row (PUSH_TEST cooldown). Answers without writing when the caller has no device or the
 * cooldown has not run out, and `null` when the channel is gone (the caller answers 404).
 */
export async function queuePushTest(t: Tenant, channelId: string, userId: string): Promise<TestResult | null> {
  await t.query('SELECT id FROM orgs WHERE id = $1 FOR KEY SHARE', [t.orgId]);
  const channel = await t.query("SELECT id FROM notification_channels WHERE org_id = $1 AND id = $2 AND type = 'push' FOR NO KEY UPDATE", [t.orgId, channelId]);
  if (channel.length === 0) return null;
  const devices = await t.query("SELECT 1 FROM devices WHERE user_id = $1 AND platform IN ('ios', 'android') LIMIT 1", [userId]);
  if (devices.length === 0) return { ok: false, error: TEST_ERRORS.pushNoDevice };
  const recent = await t.query(
    `SELECT 1 FROM (SELECT kind, payload, created_at FROM outbox WHERE org_id = $1 ORDER BY id DESC LIMIT $2) newest
      WHERE kind = 'notify' AND payload->>'source' = 'channel_test' AND payload->>'channelId' = $3 AND payload->>'userId' = $4
        AND created_at > now() - $5::float8 * interval '1 millisecond'
      LIMIT 1`,
    [t.orgId, PUSH_TEST.scanRows, channelId.toLowerCase(), userId.toLowerCase(), PUSH_TEST.cooldownMs],
  );
  if (recent.length > 0) return { ok: false, error: TEST_ERRORS.cooldown };
  await t.query("INSERT INTO outbox (org_id, kind, payload, max_attempts) VALUES ($1, 'notify', $2::jsonb, $3)", [
    t.orgId,
    JSON.stringify(pushTestPayload(channelId, userId)),
    PUSH_TEST.maxAttempts,
  ]);
  return { ok: true, error: null };
}

const WEBHOOK_OPTIONS: Omit<HttpCheckOptions, 'timeoutMs'> = {
  rules: { statusForms: 'single_list_class', looseTextEquality: false, jsonPathWithoutEquals: 'reject', maxMsBound: 'inclusive' },
  redirects: { mode: 'none' },
  body: { maxBytes: 4096, maxDecodedBytes: 4096, onExceeded: 'truncate' },
  previewMaxChars: 0,
  latencyEnds: 'headers',
  userAgent: 'Dozor-Webhook/1',
  maxHeaderChars: MAX_HEADER_CHARS,
  minTlsVersion: 'TLSv1.2',
  url: { via: 'cloud' },
};

/** Base and path of a URL for the checker; null when it cannot be split (the checker would refuse it anyway). */
export function splitUrl(url: string): { baseUrl: string; path: string } | null {
  try {
    const parsed = new URL(url);
    if (parsed.hash !== '') return null;
    return { baseUrl: parsed.origin, path: `${parsed.pathname}${parsed.search}` };
  } catch {
    return null;
  }
}

/** The headers of a webhook test: the same names as a delivery of the worker (notifier README §3), the signature over an empty body. */
export function testHeaders(secret: Hidden<string> | null, nowMs: number, deliveryId: string): { name: string; value: string; secret: boolean; secretValue?: string }[] {
  const headers: { name: string; value: string; secret: boolean; secretValue?: string }[] = [
    { name: 'X-Dozor-Event', value: 'test', secret: false },
    { name: 'X-Dozor-Delivery', value: deliveryId, secret: false },
  ];
  if (secret !== null) {
    const canonical = webhookCanonicalString({ timestampSec: Math.floor(nowMs / 1000), deliveryId, body: '' });
    if (!canonical.ok) throw new RangeError('the test delivery cannot be signed');
    const signature = signWebhook(canonical.canonical, [secret]);
    headers.push({ name: 'X-Dozor-Signature', value: signature, secret: true });
  }
  return headers;
}

/** What a tester reaches the outside with; the running API gives none (the cloud probe settings of the process, real sockets). */
export interface TesterNetwork {
  /**
   * The environment of the cloud probe settings (cloudProbeSettings of checks/probe.ts) and of the webhook ports (NOTIFIER_WEBHOOK_PORTS,
   * webhook-ports.ts, T-450); default process.env. A malformed value of either: the tester is not made.
   */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** What the public resolvers are asked over (default the c-ares transport of the checkers); tests give a fake. */
  readonly direct?: DnsTransport;
  readonly dialer?: Dialer;
  /** Where a company bot's test message goes (default https://api.telegram.org and the global fetch); tests give a fake. */
  readonly telegram?: TelegramSendOptions;
}

/**
 * What a tester sends mail with: the SMTP mailer of the process (mail/mailer.ts SMTP_MAILER; null: no SMTP_URL), its share of that
 * mailer and the cooldown.
 */
export interface TesterMail {
  readonly transport: SmtpTransport | null;
  /** The cooldown of email and Telegram tests, by channel id. Default: a TestCooldown of TEST_COOLDOWN.cooldownMs for this tester. */
  readonly cooldown?: TestCooldown;
  /**
   * T-446: the sends of the mailer this tester's letters may hold at once (CHANNEL_TEST_MAIL_SLOTS, mail/shares.ts);
   * default CHANNEL_TEST_MAIL.slots. Not a whole number of at least 1: the tester is not made.
   */
  readonly slots?: number;
  /**
   * T-492: PUBLIC_URL of the web app, the origin of the brand images of the HTML part (testMailHtml); null: plain text only. Default:
   * PUBLIC_URL of the tester's env (TesterNetwork.env) with the rules of sign-in (auth/settings.ts; a malformed value: not made).
   */
  readonly brandOrigin?: string | null;
}

export class ProductionChannelTester implements ChannelTester {
  readonly #env: ProbeEnv;
  readonly #telegramOptions: TelegramSendOptions;
  readonly #mail: SmtpTransport | null;
  readonly #cooldown: TestCooldown;
  readonly #share: TestMailShare;
  readonly #brandOrigin: string | null;
  /** The refusal of a webhook address, naming the ports of this tester (webhook-ports.ts webhookRefusal). */
  readonly #refused: string;

  constructor(network: TesterNetwork = {}, mail: TesterMail = { transport: null }) {
    this.#telegramOptions = network.telegram ?? {};
    this.#mail = mail.transport;
    this.#cooldown = mail.cooldown ?? new TestCooldown(TEST_COOLDOWN.cooldownMs);
    this.#share = new TestMailShare(mail.slots ?? CHANNEL_TEST_MAIL.slots);
    // NODE_ENV=production without CLOUD_PROBE_DENY_CIDRS does not start (as the test runs of checks/probe.ts)
    const env = network.env ?? process.env;
    // only PUBLIC_URL is passed on: the other variables of the auth settings are the auth module's to judge
    this.#brandOrigin = mail.brandOrigin !== undefined ? mail.brandOrigin : authSettingsFromEnv({ PUBLIC_URL: env['PUBLIC_URL'] }).publicUrl;
    const cloud = cloudProbeSettings(env);
    const ports = webhookPortsFromEnv(env);
    this.#refused = webhookRefusal(ports);
    this.#env = Object.freeze<ProbeEnv>({
      clock: systemClock,
      // names go to the public resolvers, never to the resolver of the API machine
      dns: cloudDnsTransport(cloud, network.direct ?? nodeDnsTransport),
      dialer: network.dialer ?? nodeDialer,
      policy: createNetworkPolicy({ addresses: { kind: 'public_only' }, denyCidrs: [...cloud.denyCidrs], ports }),
      families: [4, 6],
      hideForbiddenNames: true,
      trust: { kind: 'system' },
    });
  }

  async test(request: TestRequest, signal: AbortSignal): Promise<TestResult> {
    switch (request.type) {
      case 'webhook':
        return this.#webhook(request, signal);
      case 'telegram':
        return this.#telegram(request, signal);
      case 'email':
        return this.#email(request, signal);
      default:
        // push: the row of the worker is written in step 1 (queuePushTest), nothing is sent from here
        return { ok: false, error: TEST_ERRORS.unsupported };
    }
  }

  /**
   * The test message of a company bot: the cooldown of the channel is claimed first (kept whatever the outcome), then the webhook is
   * registered (a failure answers why, no message), then the message is sent.
   */
  async #telegram(request: Extract<TestRequest, { type: 'telegram' }>, signal: AbortSignal): Promise<TestResult> {
    if (!this.#cooldown.claim(request.channelId.toLowerCase())) return { ok: false, error: TEST_ERRORS.cooldown };
    if (request.register !== null) {
      const registered = await request.register(signal);
      if (!registered.ok) return telegramRegisterError(registered.reason);
    }
    const sent = await sendTelegramTest(request.bot.token, request.bot.chat, signal, this.#telegramOptions);
    return sent.ok ? { ok: true, error: null } : telegramSendError(sent.reason);
  }

  /**
   * The test mail to each member address, one after the other, within TEST_TIMEOUT_MS. T-446: first a send of the share of channel tests
   * (CHANNEL_TEST_MAIL), held until the last letter; none within the time answers mailBusy, nothing sent and no cooldown taken. Then the
   * cooldown of the channel is claimed and kept whatever the outcome (a server that refuses is not asked again at once). Nothing of a
   * failure is returned or logged but its class.
   */
  async #email({ channelId, to, skipped, preview }: Extract<TestRequest, { type: 'email' }>, signal: AbortSignal): Promise<TestResult> {
    if (to.length === 0) return { ok: false, error: TEST_ERRORS.emailNoMember };
    const mail = this.#mail;
    if (mail === null) return { ok: false, error: TEST_ERRORS.mailOff };
    const stop = AbortSignal.any([signal, AbortSignal.timeout(TEST_TIMEOUT_MS)]);
    const release = await this.#share.take(stop);
    if (release === null) return { ok: false, error: TEST_ERRORS.mailBusy };
    try {
      if (!this.#cooldown.claim(channelId.toLowerCase())) return { ok: false, error: TEST_ERRORS.cooldown };
      const html = testMailHtml(this.#brandOrigin, preview);
      for (const address of to) {
        if (stop.aborted) return { ok: false, error: TEST_ERRORS.timedOut };
        try {
          await mail.mailer.send(
            {
              to: address,
              subject: EMAIL_TEST_TEXT.subject,
              text: EMAIL_TEST_TEXT.text,
              ...(html === undefined ? {} : { html }),
              messageId: `<dozor-test-${randomUUID()}@${mail.domain}>`,
              kind: 'notification',
            },
            { signal: stop },
          );
        } catch {
          // a MailerError (refused, busy, unknown) or an abort: the class of the outcome only, never the address or the answer of the server
          return { ok: false, error: stop.aborted ? TEST_ERRORS.timedOut : TEST_ERRORS.mailFailed };
        }
      }
      return skipped ? { ok: false, error: TEST_ERRORS.emailSomeSkipped } : { ok: true, error: null };
    } finally {
      release();
    }
  }

  async #webhook(request: Extract<TestRequest, { type: 'webhook' }>, signal: AbortSignal): Promise<TestResult> {
    const split = splitUrl(request.url);
    if (split === null) return { ok: false, error: this.#refused };
    let headers;
    try {
      headers = testHeaders(request.secret, Date.now(), `dozor-test-${randomUUID()}`);
    } catch {
      return { ok: false, error: TEST_ERRORS.secret };
    }
    const result = await runHttpCheck(
      this.#env,
      { ...split, method: 'POST', headers, expect: { status: '2xx' } },
      { ...WEBHOOK_OPTIONS, timeoutMs: TEST_TIMEOUT_MS, signal: AbortSignal.any([signal, AbortSignal.timeout(TEST_TIMEOUT_MS)]) },
    );
    return webhookResult(result.kind, result.kind === 'response' ? result.status : null, this.#refused);
  }
}

/**
 * The answer of a webhook test from what the checker gave: nothing of the target but the class of the outcome. `refused`: the
 * sentence of a refused address (the tester's, naming its ports; default TEST_ERRORS.refused).
 */
export function webhookResult(kind: string, status: number | null, refused: string = TEST_ERRORS.refused): TestResult {
  if (kind === 'response' && status !== null) return status >= 200 && status < 300 ? { ok: true, error: null } : { ok: false, error: TEST_ERRORS.status };
  if (kind === 'refused') return { ok: false, error: refused };
  return { ok: false, error: TEST_ERRORS.unreachable };
}
