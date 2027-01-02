// One message to one subscriber of a status page (T-271 mail; Telegram and webhook since T-381): one row, one subscriber, one send.
// Everything is read again in one transaction of the company when the row is taken, and the message is sent after it (no transaction
// waits for SMTP, Telegram or a webhook):
//   - the subscriber must still be confirmed and not stopped: otherwise nothing is sent (cancelled). Its TYPE picks the channel:
//     email -> a mail; telegram -> a plain text message of the shared bot to its private chat (the value is the chat id the API
//     confirmed); webhook -> a signed JSON POST to its URL (webhook/http.ts: every resolved address checked, no redirect followed);
//   - the page must still take subscriptions; the update must still be on the page; the window must still start when it was announced
//     and must not be over (a moved window is announced again by the sweep, under a new group);
//   - every message carries the lasting unsubscribe link of the subscriber (links.ts; its hash is stored first, T-270) and the address of
//     the page; a webhook POST carries the token too.
//   - the confirmation POST of a webhook subscriber (subjects webhook_confirm / webhook_manage, written by the API's subscribe): sent
//     while the subscriber is pending and its stored confirm hash is still the hash of the token of that request (webhookConfirmLink;
//     a newer request or a stop replaced it: subject_gone), resp. while it is confirmed (manage). It carries the confirmation token and
//     the signing secret of the subscriber (@dozor/crypto/keyring statusWebhookSecret), both made here and never stored or logged.
// A channel this instance has no sender for (no mailer, no shared bot, no webhook settings) answers `retry` (status.no_sender_<type>):
// the consumer counts an attempt (its no-sender wait is for channel rows only), so such a row is tried again within the 5 attempts and
// the 60 min expiry and taken by an instance that has the sender.
// Every reason not to send is the same `recipient_gone` or `subject_gone` in the log, with keys only: the log never tells an address,
// a chat or a URL, nor whether one is subscribed.
import { webhookCanonicalString } from '@dozor/core/notify';
import { signWebhook } from '@dozor/crypto/hmac';
import { type Keyring, type StatusWebhookRef, statusWebhookSecret, statusWebhookSecrets } from '@dozor/crypto/keyring';
import type { Mailer } from '@dozor/mailer/mailer';
import type { Logger } from '../../logger.ts';
import type { DeliveryOutcome, StatusHandler, TakenStatusRow } from '../core/consumer.ts';
import { EMAIL_BODY_LIMIT, SCOPE_TIMEOUT_MS, WEBHOOK_TIMEOUT_MS } from '../core/params.ts';
import type { Query, TenantRunner } from '../core/rows.ts';
import { mailOutcome, messageIdOf } from '../email/email.ts';
import { callTelegram, chatProblemOf, type TelegramFetch, type TelegramResult, TELEGRAM_TIMEOUT_MS } from '../telegram/api.ts';
import { CHAT_REFUSED_RETRY_MS } from '../telegram/sender.ts';
import { BOT_TOKEN } from '../telegram/settings.ts';
import { postJson, type WebhookHttpSettings } from '../webhook/http.ts';
import { webhookOutcome } from '../webhook/webhook.ts';
import { confirmUrl, KEEP_UNSUBSCRIBE_HASH, pageUrl, type StatusLinks, UNSUBSCRIBE_HASHES, unsubscribeLink, unsubscribeUrl, webhookConfirmLink } from './links.ts';
import { STATUS_TELEGRAM_PARAMS, type StatusTelegramParams } from './params.ts';
import type { StatusDelivery } from './payload.ts';
import { isUpdateState, maintenanceMailHtml, maintenanceTexts, type PageFacts, type StatusTexts, type TextChannel, updateMailHtml, updateTexts, type WebhookEvent, webhookBody } from './render.ts';

export type { StatusLinks } from './links.ts';

/** The shared Dozor bot (TELEGRAM_BOT_TOKEN of the worker): status subscribers are private chats that pressed «Start» with it. */
export interface StatusTelegramSender {
  readonly botToken: string;
  /** globalThis.fetch in production; tests inject a fake Telegram. */
  readonly fetch: TelegramFetch;
  readonly timeoutMs?: number;
}

/** The webhook settings of the instance (the webhook channel's) and the keyring of the signing secrets. */
export interface StatusWebhookSender {
  readonly http: WebhookHttpSettings;
  readonly keyring: Keyring;
  /** Time of the signature; the clock of the process. */
  readonly now?: () => number;
}

export interface StatusMailOptions {
  readonly app: TenantRunner;
  readonly logger: Logger;
  readonly links: StatusLinks;
  /** The mail of email subscribers; absent: their rows are retried for an instance that has it. */
  readonly mailer?: Pick<Mailer, 'send'>;
  /** Domain of the Message-IDs, as for every mail of the notifier (NOTIFIER_MESSAGE_ID_DOMAIN); needed with `mailer`. */
  readonly messageIdDomain?: string;
  /**
   * T-485: PUBLIC_URL of the web app (not STATUS_PUBLIC_URL), the origin of the brand images of the HTML part of a mail; absent or null:
   * plain text only.
   */
  readonly brandOrigin?: string | null;
  /** T-381: Telegram subscribers; absent or null: their rows are retried for an instance that has the shared bot. */
  readonly telegram?: StatusTelegramSender | null;
  /** T-381: webhook subscribers; absent or null: their rows are retried for an instance that has the webhook settings. */
  readonly webhook?: StatusWebhookSender | null;
  readonly telegramParams?: StatusTelegramParams;
}

const SUBSCRIBER_TYPES = ['email', 'telegram', 'webhook'] as const;
type SubscriberType = (typeof SUBSCRIBER_TYPES)[number];
const isSubscriberType = (value: unknown): value is SubscriberType => typeof value === 'string' && (SUBSCRIBER_TYPES as readonly string[]).includes(value);

/** The private chat of a person (the API confirms only those, public/telegram.ts). */
const PRIVATE_CHAT = /^[1-9][0-9]{0,19}$/;

type Send =
  | { readonly channel: 'email'; readonly to: string; readonly texts: StatusTexts; readonly html: string | null }
  | { readonly channel: 'telegram'; readonly chatId: string; readonly text: string }
  | { readonly channel: 'webhook'; readonly url: string; readonly body: string; readonly event: string; readonly ref: StatusWebhookRef };

type Prepared =
  | ({ readonly status: 'send' } & Send)
  | { readonly status: 'cancel'; readonly reason: 'recipient_gone' | 'subject_gone' }
  | { readonly status: 'fail'; readonly reason: string }
  | { readonly status: 'no_sender'; readonly type: SubscriberType };

const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const time = (value: unknown): number | null => (value instanceof Date && Number.isFinite(value.getTime()) ? value.getTime() : null);

/**
 * The unsubscribe token of the subscriber, its hash kept in unsubscribe_links (KEEP_UNSUBSCRIBE_HASH, the statements of the API: written
 * unless it is there, the newest UNSUBSCRIBE_HASHES kept). It runs in the transaction of #prepare, which commits before the message is
 * sent, so the API can check every link that leaves. Two workers or a retry write it once (ON CONFLICT DO NOTHING on the key).
 */
async function keptUnsubscribeToken(query: Query, keys: readonly Buffer[], orgId: string, delivery: StatusDelivery): Promise<string> {
  const link = unsubscribeLink(keys, orgId, delivery.pageId, delivery.subscriberId);
  const [insert, prune] = KEEP_UNSUBSCRIBE_HASH;
  await query(insert, [orgId, delivery.subscriberId, link.hash]);
  await query(prune, [orgId, delivery.subscriberId, link.hash, UNSUBSCRIBE_HASHES]);
  return link.token;
}

async function orgTimeZone(query: Query, orgId: string): Promise<string> {
  const [row] = await query('SELECT timezone FROM orgs WHERE id = $1', [orgId]);
  return text(row?.['timezone']) ?? 'UTC';
}

/** The facts of an update or a window as published, or null when it is gone, moved or over. */
type Subject = { readonly kind: 'update'; readonly facts: Parameters<typeof updateTexts>[1] } | { readonly kind: 'maintenance'; readonly facts: Parameters<typeof maintenanceTexts>[1] };

export class StatusMailSender implements StatusHandler {
  readonly #o: StatusMailOptions;

  constructor(options: StatusMailOptions) {
    if (options.links.keys.length === 0) throw new RangeError('the status sender needs a link key');
    if (options.mailer !== undefined && options.messageIdDomain === undefined) throw new RangeError('the status mail needs the domain of its Message-IDs');
    const telegram = options.telegram ?? null;
    if (telegram !== null) {
      const timeoutMs = telegram.timeoutMs ?? TELEGRAM_TIMEOUT_MS;
      if (!BOT_TOKEN.test(telegram.botToken)) throw new RangeError('the status Telegram sender needs the token of the shared bot');
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > TELEGRAM_TIMEOUT_MS) throw new RangeError(`timeoutMs must be between 1 and ${TELEGRAM_TIMEOUT_MS} ms`);
    }
    const webhook = options.webhook ?? null;
    if (webhook !== null) {
      const { timeoutMs } = webhook.http;
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > WEBHOOK_TIMEOUT_MS) throw new RangeError(`http.timeoutMs must be between 1 and ${WEBHOOK_TIMEOUT_MS} ms`);
    }
    this.#o = options;
  }

  async handle(row: TakenStatusRow, signal: AbortSignal): Promise<DeliveryOutcome> {
    const { message } = row;
    if (message.kind !== 'status_delivery') return { kind: 'failed', reason: 'not_a_status_mail' };
    const delivery = message.payload;
    const prepared = await this.#o.app.tenant(row.orgId, { timeoutMs: SCOPE_TIMEOUT_MS }, ({ query }) => this.#prepare(query, row, delivery));
    if (prepared.status === 'cancel') return { kind: 'cancelled', reason: prepared.reason };
    if (prepared.status === 'no_sender') return { kind: 'retry', reason: `status.no_sender_${prepared.type}` };
    if (prepared.status === 'fail') {
      this.#o.logger.warn('status.delivery_unusable', { orgId: row.orgId, outboxId: row.id, reason: prepared.reason });
      return { kind: 'failed', reason: prepared.reason };
    }
    switch (prepared.channel) {
      case 'email':
        return this.#mail(row, prepared, signal);
      case 'telegram':
        return this.#telegram(row, delivery, prepared, signal);
      case 'webhook':
        return this.#webhook(row, prepared, signal);
    }
  }

  async #mail(row: TakenStatusRow, send: Extract<Send, { channel: 'email' }>, signal: AbortSignal): Promise<DeliveryOutcome> {
    const mailer = this.#o.mailer;
    const domain = this.#o.messageIdDomain;
    if (mailer === undefined || domain === undefined) return { kind: 'retry', reason: 'status.no_sender_email' };
    try {
      const { subject, text: body } = send.texts;
      // T-557: the layout of mails/status (made in #prepare, where the update is read); the text part keeps both languages and the links
      const { html } = send;
      await mailer.send({ to: send.to, subject, text: body, ...(html === null ? {} : { html }), messageId: messageIdOf(row.id, domain), kind: 'notification' }, { signal });
      return { kind: 'sent' };
    } catch (error) {
      return mailOutcome(error);
    }
  }

  async #telegram(row: TakenStatusRow, delivery: StatusDelivery, send: Extract<Send, { channel: 'telegram' }>, signal: AbortSignal): Promise<DeliveryOutcome> {
    const telegram = this.#o.telegram ?? null;
    if (telegram === null) return { kind: 'retry', reason: 'status.no_sender_telegram' };
    // plain text: no parse mode, so nothing of the customer's text is read as markup
    const body = { chat_id: send.chatId, text: send.text, link_preview_options: { is_disabled: true } };
    const result = await callTelegram(telegram.fetch, telegram.botToken, 'sendMessage', body, signal, telegram.timeoutMs ?? TELEGRAM_TIMEOUT_MS);
    return this.#telegramOutcome(row, delivery, result);
  }

  async #telegramOutcome(row: TakenStatusRow, delivery: StatusDelivery, result: TelegramResult): Promise<DeliveryOutcome> {
    const where = { orgId: row.orgId, outboxId: row.id };
    if (result.kind === 'ok') return { kind: 'sent' };
    if (result.kind === 'network') return result.reason === 'bad_token' ? { kind: 'failed', reason: 'telegram.bad_token' } : { kind: 'retry', reason: `telegram.${result.reason}` };
    const { status } = result;
    if (status === 429 || status >= 500) {
      const reason = status === 429 ? 'telegram.rate_limited' : `telegram.status_${String(status)}`;
      return result.retryAfterS === null ? { kind: 'retry', reason } : { kind: 'retry', reason, retryAfterMs: result.retryAfterS * 1000 };
    }
    const problem = chatProblemOf(result);
    if (problem === 'bot_token_invalid') {
      // the token of the deployment: every Telegram message fails until the operator fixes it
      this.#o.logger.error('notifier.telegram_shared_bot_refused', new Error('the shared bot token is refused'), where);
      return { kind: 'retry', reason: 'telegram.bot_token_invalid', retryAfterMs: CHAT_REFUSED_RETRY_MS };
    }
    if (problem === null) return { kind: 'failed', reason: `telegram.status_${String(status)}` };
    // the person blocked or stopped the bot, or the chat is gone: the Telegram way of saying stop (STATUS_TELEGRAM_PARAMS.refused)
    if ((this.#o.telegramParams ?? STATUS_TELEGRAM_PARAMS).refused === 'stop' && (problem === 'bot_removed' || problem === 'chat_not_found')) {
      try {
        await this.#o.app.tenant(row.orgId, { timeoutMs: SCOPE_TIMEOUT_MS }, ({ query }) =>
          query(
            `UPDATE subscribers SET unsubscribed_at = now(), confirm_hash = NULL, confirm_issued_at = NULL
              WHERE org_id = $1 AND id = $2 AND page_id = $3 AND type = 'telegram' AND unsubscribed_at IS NULL`,
            [row.orgId, delivery.subscriberId, delivery.pageId],
          ),
        );
        this.#o.logger.info('status.telegram_subscriber_stopped', { ...where, problem });
      } catch (error) {
        // the outcome stays failed; the next update refuses the same way and tries again
        this.#o.logger.error('status.telegram_stop_failed', error, where);
      }
    }
    return { kind: 'failed', reason: `telegram.${problem}` };
  }

  async #webhook(row: TakenStatusRow, send: Extract<Send, { channel: 'webhook' }>, signal: AbortSignal): Promise<DeliveryOutcome> {
    const webhook = this.#o.webhook ?? null;
    if (webhook === null) return { kind: 'retry', reason: 'status.no_sender_webhook' };
    const deliveryId = deliveryIdOf(row);
    const timestampSec = Math.floor((webhook.now ?? Date.now)() / 1000);
    const canonical = webhookCanonicalString({ timestampSec, deliveryId, body: send.body });
    if (!canonical.ok) return { kind: 'failed', reason: `webhook.${canonical.reason}` };
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'user-agent': 'Dozor-Webhook/1',
      'x-dozor-delivery': deliveryId,
      'x-dozor-event': send.event,
      // one v1 per key of the keyring, the active key first: a receiver keeps verifying after a switch of the active key
      'x-dozor-signature': signWebhook(canonical.canonical, statusWebhookSecrets(webhook.keyring, send.ref)),
    };
    return webhookOutcome(await postJson(webhook.http, send.url, headers, send.body, signal));
  }

  async #prepare(query: Query, row: TakenStatusRow, delivery: StatusDelivery): Promise<Prepared> {
    const { orgId } = row;
    const [subscriber] = await query(
      'SELECT value, type, confirmed_at, unsubscribed_at, confirm_hash, confirm_issued_at FROM subscribers WHERE org_id = $1 AND id = $2 AND page_id = $3',
      [orgId, delivery.subscriberId, delivery.pageId],
    );
    const value = text(subscriber?.['value']);
    const type: unknown = subscriber?.['type'];
    if (subscriber === undefined || value === null || !isSubscriberType(type)) return { status: 'cancel', reason: 'recipient_gone' };
    const confirmed = time(subscriber['confirmed_at']) !== null && subscriber['unsubscribed_at'] === null;
    const { subject } = delivery;
    if (subject.type === 'webhook_confirm' || subject.type === 'webhook_manage') {
      if (type !== 'webhook') return { status: 'cancel', reason: 'recipient_gone' };
      if (subject.type === 'webhook_manage' && !confirmed) return { status: 'cancel', reason: 'recipient_gone' };
      if (subject.type === 'webhook_confirm') {
        // pending, and this request's token is still the one that confirms (a newer request or a stop replaced it)
        if (time(subscriber['confirmed_at']) !== null) return { status: 'cancel', reason: 'subject_gone' };
        const stored: unknown = subscriber['confirm_hash'];
        const { hash } = webhookConfirmLink(this.#o.links.keys, orgId, delivery.pageId, delivery.subscriberId, subject.issuedAt);
        if (!(stored instanceof Uint8Array) || !hash.equals(stored) || time(subscriber['confirm_issued_at']) !== subject.issuedAt) return { status: 'cancel', reason: 'subject_gone' };
      }
    } else if (!confirmed) {
      return { status: 'cancel', reason: 'recipient_gone' };
    }
    if (!this.#canSend(type)) return { status: 'no_sender', type };
    if (type === 'telegram' && !PRIVATE_CHAT.test(value)) return { status: 'fail', reason: 'status.telegram_value_malformed' };
    const [page] = await query('SELECT name, slug, options FROM status_pages WHERE org_id = $1 AND id = $2', [orgId, delivery.pageId]);
    const name = text(page?.['name']);
    const slug = text(page?.['slug']);
    const options: unknown = page?.['options'];
    const off = typeof options === 'object' && options !== null && Reflect.get(options, 'subscriptions') === false;
    if (name === null || slug === null || off) return { status: 'cancel', reason: 'recipient_gone' };
    const { keys, publicUrl } = this.#o.links;
    // The subscriber's lasting link (T-270): the same for every message under the first key; it does not expire.
    const unsubscribeToken = await keptUnsubscribeToken(query, keys, orgId, delivery);
    const facts: PageFacts = { name, url: pageUrl(publicUrl, slug), unsubscribeUrl: unsubscribeUrl(publicUrl, slug, unsubscribeToken), timeZone: await orgTimeZone(query, orgId) };
    // Review I-2: the secret is of the request that confirms the URL (its issue time stays on the row after the confirm; a stop clears it
    // and a new request sets another), so a URL subscribed again gets a new secret. A confirm row was checked against it above.
    const confirmIssuedAtMs = time(subscriber['confirm_issued_at']);
    const ref: StatusWebhookRef | null = confirmIssuedAtMs === null ? null : { orgId, pageId: delivery.pageId, subscriberId: delivery.subscriberId, confirmIssuedAtMs };
    if (subject.type === 'webhook_confirm' || subject.type === 'webhook_manage') {
      if (ref === null) return { status: 'fail', reason: 'status.webhook_unkeyed' };
      const webhook = this.#o.webhook ?? null;
      if (webhook === null) return { status: 'no_sender', type };
      const signingSecret = statusWebhookSecret(webhook.keyring, ref).expose();
      let what: WebhookEvent = { event: 'subscription.active', signingSecret };
      if (subject.type === 'webhook_confirm') {
        const { token } = webhookConfirmLink(keys, orgId, delivery.pageId, delivery.subscriberId, subject.issuedAt);
        what = { event: 'subscription.confirm', confirm: { token, url: confirmUrl(publicUrl, slug, token) }, signingSecret };
      }
      const body = webhookBody(deliveryIdOf(row), row.nowMs, { name, url: facts.url }, { token: unsubscribeToken, url: facts.unsubscribeUrl }, what);
      return { status: 'send', channel: 'webhook', url: value, body, event: what.event, ref };
    }
    const found = await readSubject(query, row, delivery);
    if (found === null) return { status: 'cancel', reason: 'subject_gone' };
    if (type === 'webhook') {
      if (ref === null) return { status: 'fail', reason: 'status.webhook_unkeyed' };
      const what: WebhookEvent = found.kind === 'update' ? { event: 'status.update', update: found.facts } : { event: 'status.maintenance', maintenance: found.facts };
      const body = webhookBody(deliveryIdOf(row), row.nowMs, { name, url: facts.url }, { token: unsubscribeToken, url: facts.unsubscribeUrl }, what);
      return { status: 'send', channel: 'webhook', url: value, body, event: what.event, ref };
    }
    const channel: TextChannel = type;
    const texts = found.kind === 'update' ? updateTexts(facts, found.facts, channel) : maintenanceTexts(facts, found.facts, channel);
    if (type !== 'email') return { status: 'send', channel: 'telegram', chatId: value, text: texts.text };
    const origin = this.#o.brandOrigin;
    const html = found.kind === 'update' ? updateMailHtml(facts, found.facts, origin, EMAIL_BODY_LIMIT) : maintenanceMailHtml(facts, found.facts, origin, EMAIL_BODY_LIMIT);
    return { status: 'send', channel: 'email', to: value, texts, html };
  }

  #canSend(type: SubscriberType): boolean {
    switch (type) {
      case 'email':
        return this.#o.mailer !== undefined;
      case 'telegram':
        return (this.#o.telegram ?? null) !== null;
      case 'webhook':
        return (this.#o.webhook ?? null) !== null;
    }
  }
}

/** The same id for every attempt of a row (receivers drop repeats), as the webhook channel's. */
const deliveryIdOf = (row: TakenStatusRow): string => `dozor-${row.id}`;

async function readSubject(query: Query, row: TakenStatusRow, delivery: StatusDelivery): Promise<Subject | null> {
  const { subject } = delivery;
  if (subject.type === 'update') {
    const [update] = await query('SELECT state, message, at FROM status_updates WHERE org_id = $1 AND id = $2 AND page_id = $3', [row.orgId, subject.updateId, delivery.pageId]);
    const state: unknown = update?.['state'];
    const message = text(update?.['message']);
    const at = time(update?.['at']);
    if (!isUpdateState(state) || message === null || at === null) return null;
    return { kind: 'update', facts: { state, message, atMs: at } };
  }
  if (subject.type !== 'maintenance') return null;
  const [planned] = await query('SELECT title, message, starts_at, ends_at FROM maintenance_windows WHERE org_id = $1 AND id = $2', [row.orgId, subject.maintenanceId]);
  const title = text(planned?.['title']);
  const message = text(planned?.['message']);
  const starts = time(planned?.['starts_at']);
  const ends = time(planned?.['ends_at']);
  // Moved (another start: announced again under its own group) or over: nothing to announce any more.
  if (title === null || message === null || starts === null || ends === null || starts !== subject.startsAt || ends <= row.nowMs) return null;
  return { kind: 'maintenance', facts: { title, message, startsAtMs: starts, endsAtMs: ends } };
}
