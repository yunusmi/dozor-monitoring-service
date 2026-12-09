// The mails of an email subscription. Sent after the COMMIT of the request (ctx.afterCommit), like the mail of sign-in: the answer never
// waits for SMTP and is the same whether a mail leaves or not. A failure is logged with its code only; the address and the links never
// reach a log. Russian first, English below (the page has no language of its own yet).
//   confirm  double opt-in: a new, pending or stopped subscription gets the confirmation link (and the unsubscribe link)
//   manage   T-271: an address already subscribed (confirmed, not stopped) asking again gets its unsubscribe link instead, so the
//            answer and the mail count are the same for every address and nobody learns from the API whether an address is subscribed
// The mails of published updates and maintenance are the worker's (apps/worker/src/notifier/status).
import { randomUUID } from 'node:crypto';
import { createMailer, type Mailer, MailerError, secret } from '@dozor/mailer/mailer';
import type { Logger } from '../../app/index.ts';
import type { SmtpSettings } from '../auth/settings.ts';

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

export class SmtpSubscriptionMailer implements SubscriptionMailer {
  readonly #mailer: Mailer;
  readonly #domain: string;

  constructor(
    settings: SmtpSettings,
    private readonly logger: Logger,
  ) {
    this.#domain = settings.from.slice(settings.from.indexOf('@') + 1) || 'dozor.dev';
    this.#mailer = createMailer({
      host: settings.host,
      port: settings.port,
      tlsMode: settings.tlsMode,
      ...(settings.user === null || settings.password === null ? {} : { auth: { user: settings.user, password: secret(settings.password) } }),
      from: settings.from,
      clientName: this.#domain,
      timeouts: { totalTimeoutMs: 30_000, connectTimeoutMs: 10_000, greetingTimeoutMs: 10_000, idleTimeoutMs: 10_000, closeTimeoutMs: 2_000 },
      limits: { maxConcurrentSends: 4, maxServerResponseBytes: 16_384, maxBodyBytes: 100_000 },
    });
  }

  send(mail: AnySubscriptionMail): void {
    const { subject, text } = renderSubscriptionMail(mail);
    this.#mailer.send({ to: mail.to, subject, text, messageId: `<status-${randomUUID()}@${this.#domain}>`, kind: 'notification' }).then(
      () => undefined,
      (error: unknown) => this.logger.warn('status.subscription_mail_failed', { code: error instanceof MailerError ? error.code : 'unknown' }),
    );
  }
}
