// The one SMTP mailer of the API process (T-251). Sign-in mail (auth/mail.ts), the mail of status page subscriptions (public/mail.ts)
// and the test letters of e-mail channels (alerting/channel-test.ts) send through the same @dozor/mailer instance: one pool of
// connections to the server, one limit of concurrent sends (shared out by shares.ts), closed once at shutdown. Invite letters are not
// sent here (the worker sends them from the outbox, orgs/invite-delivery.ts).
// Without SMTP_URL there is no mailer (null) and each sender logs that its mail is not configured.
import { Inject, Module, type OnApplicationShutdown, type Type } from '@nestjs/common';
import { createMailer, type Mailer, type MailerConfig, secret } from '@dozor/mailer/mailer';
import type { SmtpSettings } from '../auth/settings.ts';
import { PROCESS_MAILER_SLOTS } from './shares.ts';

/** `SmtpTransport | null` of the process. */
export const SMTP_MAILER = Symbol('dozor.mail.smtp-mailer');

/** What a sender of the API needs: the mailer and the domain of its Message-IDs. */
export interface SmtpTransport {
  readonly mailer: Pick<Mailer, 'send'>;
  /** The domain of MAIL_FROM: the right part of the Message-IDs (`<auth-…@domain>`) and the EHLO name. */
  readonly domain: string;
}

export type MailerFactory = (config: MailerConfig) => Pick<Mailer, 'send' | 'close'>;

/** The domain of the sender address; `dozor.dev` for an address without one (the settings refuse it anyway). */
export function mailDomain(from: string): string {
  return from.slice(from.indexOf('@') + 1) || 'dozor.dev';
}

/** Re-exported from shares.ts (T-450), where the number and the shares of it are defined. */
export { PROCESS_MAILER_SLOTS };

/**
 * The configuration of the process mailer. At most PROCESS_MAILER_SLOTS concurrent sends (shares.ts), shared out among the senders of
 * the process, each of which keeps within its share (T-434, T-439, T-446); a send beyond the mailer's limit is refused as `busy` and
 * logged by its sender, never queued without bound.
 */
export function mailerConfig(smtp: SmtpSettings): MailerConfig {
  const domain = mailDomain(smtp.from);
  return {
    host: smtp.host,
    port: smtp.port,
    tlsMode: smtp.tlsMode,
    ...(smtp.user === null || smtp.password === null ? {} : { auth: { user: smtp.user, password: secret(smtp.password) } }),
    from: smtp.from,
    clientName: domain,
    timeouts: { totalTimeoutMs: 30_000, connectTimeoutMs: 10_000, greetingTimeoutMs: 10_000, idleTimeoutMs: 10_000, closeTimeoutMs: 2_000 },
    limits: { maxConcurrentSends: PROCESS_MAILER_SLOTS, maxServerResponseBytes: 16_384, maxBodyBytes: 100_000 },
  };
}

/** The mailer of the process; closed by the mail module at shutdown (module.ts), once. */
export class ProcessMailer implements SmtpTransport {
  readonly mailer: Pick<Mailer, 'send' | 'close'>;
  readonly domain: string;
  #closed: Promise<void> | null = null;

  constructor(smtp: SmtpSettings, make: MailerFactory = createMailer) {
    this.domain = mailDomain(smtp.from);
    this.mailer = make(mailerConfig(smtp));
  }

  /** Idempotent: a second call waits for the first. */
  close(): Promise<void> {
    this.#closed ??= this.mailer.close();
    return this.#closed;
  }
}

/**
 * A module with the mailer of `smtp` (null: no SMTP_URL, SMTP_MAILER is null), closed at shutdown. Every module that imports the SAME
 * class shares one instance (module.ts `processMail` for the process). `make`: tests pass a fake transport.
 */
export function defineMailModule(smtp: SmtpSettings | null, make?: MailerFactory): Type<unknown> {
  class MailModule implements OnApplicationShutdown {
    constructor(@Inject(SMTP_MAILER) private readonly mailer: ProcessMailer | null) {}

    async onApplicationShutdown(): Promise<void> {
      await this.mailer?.close();
    }
  }
  Module({
    providers: [{ provide: SMTP_MAILER, useFactory: (): ProcessMailer | null => (smtp === null ? null : new ProcessMailer(smtp, make)) }],
    exports: [SMTP_MAILER],
  })(MailModule);
  return MailModule;
}
