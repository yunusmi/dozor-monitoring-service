// Mail of sign-in: the email code, the reset link, and notices to the owner of an address (someone tried to sign up with it, the
// password changed). Mail leaves after the answer and never decides it: the answer is the same whether a mail goes out or not
// (no account enumeration, the time of the SMTP dialogue is not part of the answer). A failure is logged with its code only; the
// address, the code and the link never reach a log.
import { randomUUID } from 'node:crypto';
import { brandedTextHtml } from '@dozor/mailer/layout';
import { isPlainAddress, MailerError } from '@dozor/mailer/mailer';
import type { Logger } from '../../app/index.ts';
import type { SmtpTransport } from '../mail/mailer.ts';

export type Locale = 'ru' | 'en';

export type AuthMail =
  | { readonly kind: 'verify_code'; readonly to: string; readonly locale: Locale; readonly code: string }
  | { readonly kind: 'signup_existing'; readonly to: string; readonly locale: Locale; readonly resetUrl: string | null }
  | { readonly kind: 'password_reset'; readonly to: string; readonly locale: Locale; readonly resetUrl: string | null; readonly token: string }
  | { readonly kind: 'password_changed'; readonly to: string; readonly locale: Locale };

export interface AuthMailer {
  /** Queues the mail; never throws, never waits for the server. */
  send(mail: AuthMail): void;
}

/** Text of each mail; Russian first (README), English for `en`. */
export function renderAuthMail(mail: AuthMail): { subject: string; text: string } {
  const ru = mail.locale === 'ru';
  switch (mail.kind) {
    case 'verify_code':
      return ru
        ? { subject: 'Код подтверждения Dozor', text: `Ваш код подтверждения: ${mail.code}\n\nКод действует 15 минут. Если вы не регистрировались в Dozor, просто удалите это письмо.` }
        : { subject: 'Your Dozor confirmation code', text: `Your confirmation code: ${mail.code}\n\nThe code is valid for 15 minutes. If you did not sign up for Dozor, ignore this email.` };
    case 'signup_existing': {
      const reset = mail.resetUrl === null ? '' : ru ? `\n\nЗабыли пароль? Восстановите его: ${mail.resetUrl}` : `\n\nForgot your password? Reset it: ${mail.resetUrl}`;
      return ru
        ? { subject: 'Попытка регистрации в Dozor', text: `Кто-то пытался зарегистрироваться в Dozor с этим адресом, но аккаунт с ним уже есть. Если это были вы, просто войдите.${reset}\n\nЕсли это были не вы, ничего делать не нужно.` }
        : { subject: 'Sign-up attempt at Dozor', text: `Someone tried to sign up for Dozor with this address, but an account already uses it. If it was you, just sign in.${reset}\n\nIf it was not you, no action is needed.` };
    }
    case 'password_reset': {
      const link = mail.resetUrl === null ? (ru ? `Код для сброса: ${mail.token}` : `Reset token: ${mail.token}`) : mail.resetUrl;
      return ru
        ? { subject: 'Сброс пароля Dozor', text: `Чтобы задать новый пароль, откройте ссылку (действует 1 час):\n${link}\n\nЕсли вы не запрашивали сброс, просто удалите это письмо.` }
        : { subject: 'Reset your Dozor password', text: `To set a new password, open the link (valid for 1 hour):\n${link}\n\nIf you did not ask for a reset, ignore this email.` };
    }
    case 'password_changed':
      return ru
        ? { subject: 'Пароль Dozor изменён', text: 'Пароль вашего аккаунта Dozor изменён, все другие сеансы завершены. Если это были не вы, сразу восстановите пароль.' }
        : { subject: 'Your Dozor password was changed', text: 'The password of your Dozor account was changed and all other sessions were signed out. If it was not you, reset your password now.' };
    default:
      return { subject: 'Dozor', text: '' };
  }
}

/** The largest HTML part of a sign-in mail (the body limit of the process mailer, mail/mailer.ts mailerConfig). */
const MAX_HTML_BYTES = 100_000;

/**
 * T-485: the HTML part of a mail, its text (renderAuthMail, unchanged) as escaped paragraphs in the Dozor layout with the brand images
 * on `brandOrigin`; undefined without a usable origin (the mail is plain text only).
 */
export function renderAuthHtml(mail: AuthMail, brandOrigin: string | null): string | undefined {
  const { subject, text } = renderAuthMail(mail);
  return brandedTextHtml({ origin: brandOrigin, lang: mail.locale, title: subject, text, maxBytes: MAX_HTML_BYTES });
}

/** A sender that also tells when a send has settled: the send slots of mail-gate.ts count with it (T-434). */
export interface TrackedAuthMailer extends AuthMailer {
  /** Sends; resolves when the send has settled (a failure is logged here), never rejects. */
  deliver(mail: AuthMail): Promise<void>;
}

/** Sends through the one mailer of the process (modules/mail, T-251); a send runs in the background. */
export class SmtpAuthMailer implements TrackedAuthMailer {
  /**
   * @param brandOrigin T-485: PUBLIC_URL of the web app, the origin of the brand images of the HTML part (renderAuthHtml); null: plain
   * text only.
   */
  constructor(
    private readonly transport: SmtpTransport,
    private readonly logger: Logger,
    private readonly brandOrigin: string | null = null,
  ) {}

  send(mail: AuthMail): void {
    void this.deliver(mail);
  }

  deliver(mail: AuthMail): Promise<void> {
    const { subject, text } = renderAuthMail(mail);
    const html = renderAuthHtml(mail, this.brandOrigin);
    const messageId = `<auth-${randomUUID()}@${this.transport.domain}>`;
    return this.transport.mailer.send({ to: mail.to, subject, text, ...(html === undefined ? {} : { html }), messageId, kind: 'auth' }).then(
      () => undefined,
      (error: unknown) => {
        const code = error instanceof MailerError ? error.code : 'unknown';
        this.logger.warn('auth.mail_failed', { kind: mail.kind, code });
      },
    );
  }
}

/** No SMTP_URL: nothing is sent; the kind of the mail is logged so that a stand shows why no code arrived. */
export class UnconfiguredAuthMailer implements TrackedAuthMailer {
  constructor(private readonly logger: Logger) {}

  send(mail: AuthMail): void {
    this.logger.warn('auth.mail_not_configured', { kind: mail.kind });
  }

  deliver(mail: AuthMail): Promise<void> {
    this.send(mail);
    return Promise.resolve();
  }
}

/** The sender of sign-in mail on the mailer of the process (SMTP_MAILER of modules/mail; null without SMTP_URL). */
export function createAuthMailer(transport: SmtpTransport | null, logger: Logger, brandOrigin: string | null = null): TrackedAuthMailer {
  return transport === null ? new UnconfiguredAuthMailer(logger) : new SmtpAuthMailer(transport, logger, brandOrigin);
}

/**
 * The delivery of a sender for the gate: the tracked senders of this file report when a send settled; any other sender (tests pass
 * their own) counts as settled once `send` returned.
 */
export function deliveryOf(mailer: AuthMailer): (mail: AuthMail) => Promise<void> {
  if (mailer instanceof SmtpAuthMailer || mailer instanceof UnconfiguredAuthMailer) return (mail) => mailer.deliver(mail);
  return (mail) => {
    mailer.send(mail);
    return Promise.resolve();
  };
}

/**
 * The rule of the mailer for an address (Q-61): an account whose address the mailer refuses could never be confirmed, so sign-up
 * refuses it first. Stricter than the contract's `Email`.
 */
export function mailerAccepts(email: string): boolean {
  return isPlainAddress(email);
}
