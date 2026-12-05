// The confirmation mail of an email subscription (double opt-in). Sent after the COMMIT of the request (ctx.afterCommit), like the
// mail of sign-in: the answer never waits for SMTP and is the same whether a mail leaves or not. A failure is logged with its code only;
// the address and the link never reach a log. Russian first, English below (the page has no language of its own yet).
import { randomUUID } from 'node:crypto';
import { createMailer, type Mailer, MailerError, secret } from '@dozor/mailer/mailer';
import type { Logger } from '../../app/index.ts';
import type { SmtpSettings } from '../auth/settings.ts';

export interface SubscriptionMail {
  readonly to: string;
  readonly pageName: string;
  readonly confirmUrl: string;
  readonly unsubscribeUrl: string;
}

export interface SubscriptionMailer {
  /** Queues the mail; never throws, never waits for the server. */
  send(mail: SubscriptionMail): void;
}

/** One line of customer text in a subject or a body line: no line breaks, bounded. */
const oneLine = (value: string, max: number): string => value.replace(/\s+/g, ' ').trim().slice(0, max);

export function renderSubscriptionMail(mail: SubscriptionMail): { subject: string; text: string } {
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

  send(mail: SubscriptionMail): void {
    const { subject, text } = renderSubscriptionMail(mail);
    this.#mailer.send({ to: mail.to, subject, text, messageId: `<status-${randomUUID()}@${this.#domain}>`, kind: 'notification' }).then(
      () => undefined,
      (error: unknown) => this.logger.warn('status.subscription_mail_failed', { code: error instanceof MailerError ? error.code : 'unknown' }),
    );
  }
}
