// The mails of an email subscription. Sent after the COMMIT of the request (ctx.afterCommit), like the mail of sign-in: the answer never
// waits for SMTP and is the same whether a mail leaves or not. A failure is logged with its code only; the address and the links never
// reach a log. Russian first, English below (the page has no language of its own yet).
//   confirm  double opt-in: a new, pending or stopped subscription gets the confirmation link (and the unsubscribe link)
//   manage   T-271: an address already subscribed (confirmed, not stopped) asking again gets its unsubscribe link instead, so the
//            answer and the mail count are the same for every address and nobody learns from the API whether an address is subscribed
// The mails of published updates and maintenance are the worker's (apps/worker/src/notifier/status).
// T-439: both kinds share a slot share of the process mailer and an hourly budget of the process (SmtpSubscriptionMailer below).
import { randomUUID } from 'node:crypto';
import { type MailContent, renderMail } from '@dozor/mailer/layout';
import { MailerError } from '@dozor/mailer/mailer';
import type { Logger } from '../../app/index.ts';
import { RateLimiter } from '../../app/rate-limit.ts';
import type { SmtpTransport } from '../mail/mailer.ts';
import { checkSubscriptionMailLimits, type SubscriptionMailLimits } from './settings.ts';

export interface SubscriptionMail {
  readonly kind?: 'confirm';
  readonly to: string;
  readonly pageName: string;
  readonly confirmUrl: string;
  readonly unsubscribeUrl: string;
}

/** T-271: the mail to an address that is subscribed already: how to stop, and the page. */
export interface ManageSubscriptionMail {
  readonly kind: 'manage';
  readonly to: string;
  readonly pageName: string;
  readonly pageUrl: string;
  readonly unsubscribeUrl: string;
}

export type AnySubscriptionMail = SubscriptionMail | ManageSubscriptionMail;

export interface SubscriptionMailer {
  /** Queues the mail; never throws, never waits for the server. */
  send(mail: AnySubscriptionMail): void;
}

/** One line of customer text in a subject or a body line: no line breaks, bounded. */
const oneLine = (value: string, max: number): string => value.replace(/\s+/g, ' ').trim().slice(0, max);

function renderManageMail(mail: ManageSubscriptionMail): { subject: string; text: string } {
  const name = oneLine(mail.pageName, 120);
  return {
    subject: `Ваша подписка: ${name} / Your subscription`,
    text: [
      `Вы (или кто-то с вашим адресом) снова попросили подписку на обновления статус-страницы «${name}».`,
      'Этот адрес уже подписан, ничего менять не нужно: письма об обновлениях и плановых работах продолжат приходить.',
      `Страница статуса: ${mail.pageUrl}`,
      `Отписаться: ${mail.unsubscribeUrl}`,
      'Чтобы выбрать другие компоненты, отпишитесь и подпишитесь снова.',
      '',
      '---',
      `You (or someone using your address) asked again for updates of the status page "${name}".`,
      'This address is subscribed already, nothing needs to change: updates and maintenance notices keep coming.',
      `Status page: ${mail.pageUrl}`,
      `Unsubscribe: ${mail.unsubscribeUrl}`,
      'To choose other components, unsubscribe and subscribe again.',
    ].join('\n'),
  };
}

export function renderSubscriptionMail(mail: AnySubscriptionMail): { subject: string; text: string } {
  if (mail.kind === 'manage') return renderManageMail(mail);
  const name = oneLine(mail.pageName, 120);
  return {
    subject: `Подтвердите подписку: ${name} / Confirm your subscription`,
    text: [
      `Вы (или кто-то с вашим адресом) подписались на обновления статус-страницы «${name}».`,
      `Чтобы получать письма, подтвердите подписку (ссылка действует 7 дней):`,
      mail.confirmUrl,
      '',
      'Если вы не подписывались, ничего делать не нужно: без подтверждения писем не будет.',
      `Отписаться: ${mail.unsubscribeUrl}`,
      '',
      '---',
      `You (or someone using your address) subscribed to updates of the status page "${name}".`,
      'To receive them, confirm the subscription (the link is valid for 7 days):',
      mail.confirmUrl,
      '',
      'If it was not you, ignore this email: nothing is sent without a confirmation.',
      `Unsubscribe: ${mail.unsubscribeUrl}`,
    ].join('\n'),
  };
}

/** The largest HTML part of a subscription mail (the body limit of the process mailer, mail/mailer.ts mailerConfig). */
const MAX_HTML_BYTES = 100_000;

/**
 * The HTML part of a mail in the layout of mails/status (T-557; T-485 before): it writes as the status page (its name on top), one
 * button (confirm, or open the page), the unsubscribe link and "Работает на Dozor" at the bottom; the English words in the note, as the
 * text has both languages. Undefined without a usable origin (the mail is plain text only). The text part is unchanged.
 */
export function renderSubscriptionHtml(mail: AnySubscriptionMail, brandOrigin: string | null): string | undefined {
  const { subject } = renderSubscriptionMail(mail);
  const name = oneLine(mail.pageName, 120);
  const confirm = mail.kind !== 'manage';
  const content: MailContent = {
    lang: 'ru',
    subject,
    sender: name === '' ? null : name,
    preheader: confirm ? 'Подтвердите подписку, ссылка действует 7 дней' : 'Этот адрес уже подписан',
    heading: confirm ? 'Подтвердите подписку' : 'Вы уже подписаны',
    lead: confirm
      ? [`Вы (или кто-то с вашим адресом) подписались на обновления статус-страницы «${name}». Без подтверждения писем не будет`]
      : [`Этот адрес уже подписан на обновления статус-страницы «${name}», ничего менять не нужно. Чтобы выбрать другие компоненты, отпишитесь и подпишитесь снова`],
    button: confirm ? { label: 'Подтвердить подписку', href: mail.confirmUrl } : { label: 'Открыть статус', href: mail.pageUrl },
    note: confirm
      ? `Confirm your subscription to "${name}": the link is valid for 7 days. If it was not you, ignore this email.`
      : `This address is subscribed to "${name}" already, nothing needs to change.`,
    footer: [confirm ? 'Если вы не подписывались, ничего делать не нужно' : `Вы подписались на новости о работе ${name}`],
    footerLinks: [{ label: 'Отписаться / Unsubscribe', href: mail.unsubscribeUrl }],
    poweredBy: 'Работает на Dozor',
  };
  return renderMail(content, { origin: brandOrigin, maxBytes: MAX_HTML_BYTES }) ?? undefined;
}

/** Hour of the budget of subscription mail. */
export const HOUR_MS = 3_600_000;
/** T-439: letters waiting for a slot of subscription mail; one more is dropped (`busy`). */
export const MAIL_QUEUE = 16;
/** T-439: a letter that waited longer than this for a slot is dropped when its turn comes (`stale`), never sent late. */
export const QUEUE_WAIT_MS = 60_000;
/** T-439: dropped letters are logged at most this often per reason, with the count since the last line. */
export const DROP_LOG_MS = 60_000;

/** Why a letter was not sent: over the budget of the hour, the queue full, or it waited too long for a slot. */
export type DropReason = 'budget' | 'busy' | 'stale';

export interface SubscriptionMailerOptions {
  /** `mailLimits` of the public settings (module.ts), checked against the slots of sign-in when they were read. */
  readonly limits: SubscriptionMailLimits;
  /** Milliseconds of the budget window, the queue wait and the log pause; default Date.now. */
  readonly now?: () => number;
  /**
   * T-485: PUBLIC_URL of the web app (not the status host), the origin of the brand images of the HTML part (renderSubscriptionHtml);
   * absent or null: plain text only.
   */
  readonly brandOrigin?: string | null;
}

interface Waiting {
  readonly mail: AnySubscriptionMail;
  readonly since: number;
}

/**
 * Sends through the one mailer of the process (modules/mail, T-251; closed there at shutdown); a send runs in the background.
 * T-439: subscription mail goes to addresses anybody can type, so it is capped in this process beside the per-requester limits of the
 * controller:
 *  - slots: at most `limits.slots` letters are being sent at once (2 of the 8 sends of the mailer by default); the settings refuse to
 *    start when these and the slots of sign-in (T-434 lanes) together exceed the mailer, so sign-in mail always has its own lanes free
 *    of subscription mail (channel tests of alerting are not counted yet, T-446). A letter without a slot waits in a short queue (MAIL_QUEUE, at most QUEUE_WAIT_MS): a burst
 *    of real subscribers (a page announced during an incident) is a few letters at once, and SMTP takes seconds per letter, so dropping
 *    at once would lose real letters, while a bounded queue with a bounded wait cannot hold memory or send a letter minutes late;
 *  - budget: at most `limits.perHour` letters per hour (a fixed window), counted when a letter gets a slot or a queue place.
 * A letter over either is not sent and the answer of the request does not change (it left already: 202, the same for every address).
 * Drops are logged grouped by reason, at most once per DROP_LOG_MS, with counts only: never an address, a page or a link.
 */
export class SmtpSubscriptionMailer implements SubscriptionMailer {
  readonly #transport: SmtpTransport;
  readonly #logger: Logger;
  readonly #slots: number;
  readonly #budget: RateLimiter;
  readonly #now: () => number;
  readonly #brandOrigin: string | null;
  readonly #waiting: Waiting[] = [];
  readonly #drops = new Map<DropReason, { count: number; loggedAt: number | null }>();
  #running = 0;

  constructor(transport: SmtpTransport, logger: Logger, options: SubscriptionMailerOptions) {
    const limits = checkSubscriptionMailLimits(options.limits);
    this.#transport = transport;
    this.#logger = logger;
    this.#slots = limits.slots;
    this.#budget = new RateLimiter({ limit: limits.perHour, windowMs: HOUR_MS });
    this.#now = options.now ?? Date.now;
    this.#brandOrigin = options.brandOrigin ?? null;
  }

  send(mail: AnySubscriptionMail): void {
    const now = this.#now();
    const free = this.#running < this.#slots;
    if (!free && this.#waiting.length >= MAIL_QUEUE) {
      this.#dropped('busy', now);
      return;
    }
    if (this.#budget.hit('subscription', now) !== null) {
      this.#dropped('budget', now);
      return;
    }
    if (free) this.#start(mail);
    else this.#waiting.push({ mail, since: now });
  }

  /** Letters being sent now (tests). */
  get running(): number {
    return this.#running;
  }

  /** Letters waiting for a slot (tests). */
  get waiting(): number {
    return this.#waiting.length;
  }

  #start(mail: AnySubscriptionMail): void {
    this.#running += 1;
    let settled: Promise<unknown>;
    try {
      const { subject, text } = renderSubscriptionMail(mail);
      const html = renderSubscriptionHtml(mail, this.#brandOrigin);
      settled = this.#transport.mailer.send({
        to: mail.to,
        subject,
        text,
        ...(html === undefined ? {} : { html }),
        messageId: `<status-${randomUUID()}@${this.#transport.domain}>`,
        kind: 'notification',
      });
    } catch (error: unknown) {
      settled = Promise.reject(error instanceof Error ? error : new Error('the sender threw'));
    }
    void settled
      .then(
        () => undefined,
        (error: unknown) => this.#logger.warn('status.subscription_mail_failed', { code: error instanceof MailerError ? error.code : 'unknown' }),
      )
      .finally(() => {
        this.#running -= 1;
        this.#next();
      })
      .catch(() => undefined);
  }

  /** The next letter that has not waited too long; the stale ones before it are dropped. */
  #next(): void {
    const now = this.#now();
    for (let head = this.#waiting.shift(); head !== undefined; head = this.#waiting.shift()) {
      // A clock that went back counts as no wait; NaN never passes as fresh.
      if (!(now - head.since <= QUEUE_WAIT_MS)) {
        this.#dropped('stale', now);
        continue;
      }
      this.#start(head.mail);
      return;
    }
  }

  #dropped(reason: DropReason, now: number): void {
    const entry = this.#drops.get(reason) ?? { count: 0, loggedAt: null };
    entry.count += 1;
    this.#drops.set(reason, entry);
    if (entry.loggedAt !== null && now - entry.loggedAt < DROP_LOG_MS && now >= entry.loggedAt) return;
    this.#logger.warn('status.subscription_mail_dropped', { reason, dropped: entry.count });
    entry.count = 0;
    entry.loggedAt = now;
  }
}
