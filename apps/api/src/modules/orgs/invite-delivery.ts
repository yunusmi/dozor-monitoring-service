// How the link of an invite reaches the invited address. The token exists only here and in the link: the database keeps its hash.
// The letter leaves after the COMMIT of the request that made the invite (create or resend), through the mailer port of @dozor/mailer
// with the SMTP settings of the sign-in module (kind `invite`); a rolled back invite sends nothing. There is no outbox kind for mail
// (core has none, the ops outbox knows notify, webhook and status_email), so a letter that fails is not retried: the failure is
// logged with its code only (never the address, the token or the link) and the admin sends the invite again (resend, a new link).
// Without SMTP_URL nothing is sent and the kind is logged, like the mail of sign-in (UnconfiguredAuthMailer).
import { randomUUID } from 'node:crypto';
import { Inject, Injectable, type OnApplicationShutdown } from '@nestjs/common';
import type { Secret } from '@dozor/crypto/redact';
import { createMailer, type Mailer, MailerError, secret } from '@dozor/mailer/mailer';
import { LOGGER, type Logger } from '../../app/index.ts';
import type { AuthSettings } from '../auth/settings.ts';
import { AUTH_SETTINGS } from '../auth/tokens.ts';
import type { CommitHook } from './access-changes.ts';

export const INVITE_DELIVERY = Symbol('dozor.orgs.invite-delivery');

export type InviteLocale = 'ru' | 'en';

export interface InviteLetter {
  readonly inviteId: string;
  readonly email: string;
  readonly expiresAt: Date;
  /** The user id of the sender. */
  readonly invitedBy: string;
  /** The name of the company as its admins wrote it. */
  readonly orgName: string;
  /** The language of the sender (the invited person has no account yet). */
  readonly locale: InviteLocale;
  /** Shown once in the link, never logged, never stored. */
  readonly token: Secret<string>;
}

export interface InviteDelivery {
  /** Sends the letter after `hook` committed; never throws, never waits for the mail server. */
  deliver(hook: CommitHook, letter: InviteLetter): void;
}

/** The link the web app opens (`/invites/accept#token=`, apps/web auth feature); the token sits in the fragment: it never reaches a server request line, Referer or access log. Without PUBLIC_URL the token itself. */
export function inviteLink(publicUrl: string | null, token: string): string | null {
  return publicUrl === null ? null : `${publicUrl}/invites/accept#token=${encodeURIComponent(token)}`;
}

/** Text of the letter; Russian first, English for `en`. The company name goes into the body only (never a header). */
export function renderInviteMail(letter: InviteLetter, publicUrl: string | null): { subject: string; text: string } {
  const ru = letter.locale === 'ru';
  const token = letter.token.expose();
  const link = inviteLink(publicUrl, token) ?? (ru ? `Код приглашения: ${token}` : `Invite code: ${token}`);
  const until = letter.expiresAt.toISOString().slice(0, 10);
  return ru
    ? {
        subject: 'Приглашение в Dozor',
        text: `Вас пригласили в компанию «${letter.orgName}» в Dozor. Чтобы принять приглашение, откройте ссылку (действует до ${until}):\n${link}\n\nЕсли вы не ждали приглашения, просто удалите это письмо.`,
      }
    : {
        subject: 'Invitation to Dozor',
        text: `You have been invited to the company "${letter.orgName}" at Dozor. To accept, open the link (valid until ${until}):\n${link}\n\nIf you did not expect an invitation, ignore this email.`,
      };
}

/** Through @dozor/mailer (T-029), one mailer per process, with the SMTP settings of the sign-in module. */
export class SmtpInviteDelivery implements InviteDelivery {
  readonly #mailer: Mailer;
  readonly #domain: string;

  constructor(
    private readonly settings: AuthSettings & { readonly smtp: NonNullable<AuthSettings['smtp']> },
    private readonly logger: Logger,
  ) {
    const smtp = settings.smtp;
    this.#domain = smtp.from.slice(smtp.from.indexOf('@') + 1) || 'dozor.dev';
    this.#mailer = createMailer({
      host: smtp.host,
      port: smtp.port,
      tlsMode: smtp.tlsMode,
      ...(smtp.user === null || smtp.password === null ? {} : { auth: { user: smtp.user, password: secret(smtp.password) } }),
      from: smtp.from,
      clientName: this.#domain,
      timeouts: { totalTimeoutMs: 30_000, connectTimeoutMs: 10_000, greetingTimeoutMs: 10_000, idleTimeoutMs: 10_000, closeTimeoutMs: 2_000 },
      limits: { maxConcurrentSends: 4, maxServerResponseBytes: 16_384, maxBodyBytes: 100_000 },
    });
  }

  deliver(hook: CommitHook, letter: InviteLetter): void {
    hook.afterCommit(() => {
      const { subject, text } = renderInviteMail(letter, this.settings.publicUrl);
      const messageId = `<invite-${randomUUID()}@${this.#domain}>`;
      this.#mailer.send({ to: letter.email, subject, text, messageId, kind: 'invite' }).then(
        () => undefined,
        (error: unknown) => {
          const code = error instanceof MailerError ? error.code : 'unknown';
          this.logger.warn('orgs.invite_mail_failed', { invite_id: letter.inviteId, code });
        },
      );
    });
  }

  close(): Promise<void> {
    return this.#mailer.close();
  }
}

/** No SMTP_URL: nothing is sent; the invite id is logged so that a stand shows why no letter arrived. */
export class UnconfiguredInviteDelivery implements InviteDelivery {
  constructor(private readonly logger: Logger) {}

  deliver(hook: CommitHook, letter: InviteLetter): void {
    hook.afterCommit(() => this.logger.warn('orgs.invite_mail_not_configured', { invite_id: letter.inviteId }));
  }
}

/** The delivery of the process: SMTP of the settings, or the logging stand-in. Closes the mailer at shutdown. */
@Injectable()
export class DefaultInviteDelivery implements InviteDelivery, OnApplicationShutdown {
  readonly #inner: SmtpInviteDelivery | UnconfiguredInviteDelivery;

  constructor(@Inject(AUTH_SETTINGS) settings: AuthSettings, @Inject(LOGGER) logger: Logger) {
    const smtp = settings.smtp;
    this.#inner = smtp === null ? new UnconfiguredInviteDelivery(logger) : new SmtpInviteDelivery({ ...settings, smtp }, logger);
  }

  deliver(hook: CommitHook, letter: InviteLetter): void {
    this.#inner.deliver(hook, letter);
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.#inner instanceof SmtpInviteDelivery) await this.#inner.close();
  }
}
