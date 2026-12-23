// The one SMTP mailer of the API process (T-251). Sign-in mail (auth/mail.ts), the mail of status page subscriptions (public/mail.ts)
// and the test letters of e-mail channels (alerting/channel-test.ts) send through the same @dozor/mailer instance: one pool of connections to the server, one limit of concurrent sends, closed once at
// shutdown. Invite letters are not sent here (the worker sends them from the outbox, orgs/invite-delivery.ts).
// Without SMTP_URL there is no mailer (null) and each sender logs that its mail is not configured.
import { Inject, Module, type OnApplicationShutdown, type Type } from '@nestjs/common';
import { createMailer, type Mailer, type MailerConfig, secret } from '@dozor/mailer/mailer';
import type { SmtpSettings } from '../auth/settings.ts';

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

/**
 * The concurrent sends of the one mailer of the process (`maxConcurrentSends` of `mailerConfig`): the only definition of the number
 * (T-446; auth/settings.ts and public/settings.ts import it). Every sender of the API holds a share of them: sign-in
 * (AUTH_MAIL_UNCONFIRMED_SLOTS, AUTH_MAIL_ACCOUNT_SLOTS), status page subscriptions (STATUS_MAIL_SLOTS) and alerting channel tests
 * (CHANNEL_TEST_MAIL_SLOTS); `checkMailerShares` refuses a process whose shares together exceed it.
 */
export const PROCESS_MAILER_SLOTS = 8;

/** One share of the process mailer: the variable that sets it (named in a refusal, never its value) and its sends. */
export interface MailerShare {
  readonly variable: string;
  readonly slots: number;
}

/**
 * Throws unless every share is a whole number of at least 1 and the shares together fit in the PROCESS_MAILER_SLOTS of the mailer
 * (NaN, a fraction or 0 never passes; no shares at all is refused too). A sum over the mailer would let one sender make @dozor/mailer
 * refuse the mail of another as `busy`. The message names the variables only.
 */
export function checkMailerShares(shares: readonly MailerShare[]): void {
  const total = shares.reduce((sum, share) => sum + share.slots, 0);
  if (shares.length > 0 && shares.every((share) => Number.isSafeInteger(share.slots) && share.slots >= 1) && total <= PROCESS_MAILER_SLOTS) return;
  const names = shares.map((share) => share.variable);
  const listed = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1) ?? ''}` : (names[0] ?? 'the mail shares');
  throw new TypeError(`${listed}: together at most ${PROCESS_MAILER_SLOTS}, the sends of the mailer`);
}

/**
 * The configuration of the process mailer. The limits are the larger of the two senders before T-251 (sign-in 8, subscriptions 4
 * concurrent sends); a send beyond them is refused as `busy` and logged by its sender, never queued without bound.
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
