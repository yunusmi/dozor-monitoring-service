// Mail of sign-in: the email code, the reset link, and notices to the owner of an address (someone tried to sign up with it, the
// password changed). Mail leaves after the answer and never decides it: the answer is the same whether a mail goes out or not
// (no account enumeration, the time of the SMTP dialogue is not part of the answer). A failure is logged with its code only; the
// address, the code and the link never reach a log.
import { randomUUID } from 'node:crypto';
import { createMailer, isPlainAddress, type Mailer, MailerError, secret } from '@dozor/mailer/mailer';
import type { Logger } from '../../app/index.ts';
import type { AuthSettings } from './settings.ts';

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

/** Sends through @dozor/mailer (T-029). One mailer per process; a send runs in the background. */
export class SmtpAuthMailer implements AuthMailer {
  readonly #mailer: Mailer;
  readonly #domain: string;

  constructor(
    settings: NonNullable<AuthSettings['smtp']>,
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
      limits: { maxConcurrentSends: 8, maxServerResponseBytes: 16_384, maxBodyBytes: 100_000 },
    });
  }

  send(mail: AuthMail): void {
    const { subject, text } = renderAuthMail(mail);
    const messageId = `<auth-${randomUUID()}@${this.#domain}>`;
    this.#mailer.send({ to: mail.to, subject, text, messageId, kind: 'auth' }).then(
      () => undefined,
      (error: unknown) => {
        const code = error instanceof MailerError ? error.code : 'unknown';
        this.logger.warn('auth.mail_failed', { kind: mail.kind, code });
      },
    );
  }

  close(): Promise<void> {
    return this.#mailer.close();
  }
}

/** No SMTP_URL: nothing is sent; the kind of the mail is logged so that a stand shows why no code arrived. */
export class UnconfiguredAuthMailer implements AuthMailer {
  constructor(private readonly logger: Logger) {}

  send(mail: AuthMail): void {
    this.logger.warn('auth.mail_not_configured', { kind: mail.kind });
  }
}

export function createAuthMailer(settings: AuthSettings, logger: Logger): AuthMailer {
  return settings.smtp === null ? new UnconfiguredAuthMailer(logger) : new SmtpAuthMailer(settings.smtp, logger);
}

/**
 * The rule of the mailer for an address (Q-61): an account whose address the mailer refuses could never be confirmed, so sign-up
 * refuses it first. Stricter than the contract's `Email`.
 */
export function mailerAccepts(email: string): boolean {
  return isPlainAddress(email);
}
