// Mail of sign-in: the email code, the reset link, and notices to the owner of an address (someone tried to sign up with it, the
// password changed). Mail leaves after the answer and never decides it: the answer is the same whether a mail goes out or not
// (no account enumeration, the time of the SMTP dialogue is not part of the answer). A failure is logged with its code only; the
// address, the code and the link never reach a log.
import { randomUUID } from 'node:crypto';
import { type MailContent, renderMail } from '@dozor/mailer/layout';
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

/** The words of the HTML part (design_handoffs/dozor-next/mails code and reset); the text part stays renderAuthMail's. */
function authContent(mail: AuthMail): MailContent {
  const ru = mail.locale === 'ru';
  const { subject, text } = renderAuthMail(mail);
  const base = { lang: mail.locale, subject };
  switch (mail.kind) {
    case 'verify_code':
      return {
        ...base,
        preheader: ru ? 'Работает 15 минут. Никому его не говорите' : 'Works for 15 minutes. Do not share it',
        heading: ru ? 'Ваш код' : 'Your code',
        lead: [ru ? 'Введите его на странице, где вы регистрируетесь' : 'Enter it on the page where you are signing up'],
        code: mail.code,
        footer: [ru ? 'Код работает 15 минут. Не регистрировались? Просто удалите письмо' : 'The code works for 15 minutes. Did not sign up? Just delete the email'],
      };
    case 'password_reset':
      return {
        ...base,
        preheader: ru ? 'Работает один час' : 'Works for one hour',
        heading: ru ? 'Придумайте новый пароль' : 'Set a new password',
        lead: [
          ru ? 'Старый пароль перестанет работать, а на других устройствах нужно будет войти заново' : 'The old password will stop working, and you will need to sign in again on other devices',
          // without PUBLIC_URL there is no link: the token itself, as in the text part
          ...(mail.resetUrl === null ? [ru ? `Код для сброса: ${mail.token}` : `Reset token: ${mail.token}`] : []),
        ],
        button: { label: ru ? 'Задать новый пароль' : 'Set a new password', href: mail.resetUrl },
        footer: [ru ? 'Ссылка работает один час. Не просили? Ничего не делайте, пароль останется прежним' : 'The link works for one hour. Did not ask? Do nothing, the password stays the same'],
      };
    case 'signup_existing':
      return {
        ...base,
        preheader: ru ? 'Аккаунт с этим адресом уже есть' : 'An account already uses this address',
        heading: subject,
        lead: [
          ru
            ? 'Кто-то пытался зарегистрироваться в Dozor с этим адресом, но аккаунт с ним уже есть. Если это были вы, просто войдите'
            : 'Someone tried to sign up for Dozor with this address, but an account already uses it. If it was you, just sign in',
        ],
        button: { label: ru ? 'Восстановить пароль' : 'Reset the password', href: mail.resetUrl },
        footer: [ru ? 'Если это были не вы, ничего делать не нужно' : 'If it was not you, no action is needed'],
      };
    case 'password_changed':
      return { ...base, preheader: text, heading: subject, lead: [text] };
    default:
      return { ...base, heading: subject };
  }
}

/**
 * The HTML part of a mail in the layout of mails/ (T-557; T-485 before): the mark on `brandOrigin`, the heading, the code or the one
 * button, why it came; undefined without a usable origin (the mail is plain text only). The text part (renderAuthMail) is unchanged.
 */
export function renderAuthHtml(mail: AuthMail, brandOrigin: string | null): string | undefined {
  return renderMail(authContent(mail), { origin: brandOrigin, maxBytes: MAX_HTML_BYTES }) ?? undefined;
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
