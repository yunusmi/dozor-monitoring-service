// T-485, T-557: the HTML part of sign-in mail in the layout of mails/. No mail server: the transport keeps what it is given.
import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { parseKeyring } from '@dozor/crypto/keyring';
import { BRAND_FOOTER_PATH, BRAND_HEADER_PATH } from '@dozor/mailer/layout';
import type { MailMessage, SendResult } from '@dozor/mailer/mailer';
import { describe, expect, it } from 'vitest';
import { createApi } from '../../app/bootstrap.ts';
import { createLogger } from '../../app/logger.ts';
import type { ApiDatabase } from '../../app/tokens.ts';
import { defineMailModule } from '../mail/mailer.ts';
import { defineAuthCore } from './core.ts';
import { type AuthMail, type AuthMailer, createAuthMailer, deliveryOf, renderAuthHtml, renderAuthMail } from './mail.ts';
import { authSettingsFromEnv } from './settings.ts';
import { AUTH_MAIL } from './tokens.ts';

const BRAND = 'https://app.dozor.example';

function transport() {
  const sent: MailMessage[] = [];
  const send = (message: MailMessage): Promise<SendResult> => {
    sent.push(message);
    return Promise.resolve({ status: 'sent', messageId: message.messageId, kind: message.kind });
  };
  return { sent, transport: { mailer: { send }, domain: 'mail.dozor.example' } };
}

const logger = createLogger(() => undefined);

const MAILS: readonly AuthMail[] = [
  { kind: 'verify_code', to: 'a@example.test', locale: 'ru', code: '123456' },
  { kind: 'verify_code', to: 'a@example.test', locale: 'en', code: '123456' },
  { kind: 'signup_existing', to: 'a@example.test', locale: 'ru', resetUrl: `${BRAND}/reset#token=t1` },
  { kind: 'signup_existing', to: 'a@example.test', locale: 'en', resetUrl: null },
  { kind: 'password_reset', to: 'a@example.test', locale: 'en', resetUrl: `${BRAND}/reset#token=t2&x=1`, token: 't2' },
  { kind: 'password_reset', to: 'a@example.test', locale: 'ru', resetUrl: null, token: '<script>t3</script>' },
  { kind: 'password_changed', to: 'a@example.test', locale: 'ru' },
];

describe('sign-in mail: the HTML part in the layout of mails/ (T-485, T-557)', () => {
  it.each(MAILS.map((mail) => [`${mail.kind} ${mail.locale}`, mail] as const))('%s: the 22 px mark on PUBLIC_URL, no header image, the text unchanged', async (_name, mail) => {
    const t = transport();
    await createAuthMailer(t.transport, logger, BRAND).deliver(mail);
    const [sent] = t.sent;
    expect(sent?.text).toBe(renderAuthMail(mail).text);
    expect(sent?.subject).toBe(renderAuthMail(mail).subject);
    const html = sent?.html ?? '';
    expect(html).not.toContain(BRAND_HEADER_PATH);
    expect(html).toContain(`<img src="${BRAND}${BRAND_FOOTER_PATH}" width="22" height="22" alt=""`);
    expect(html).toContain('&nbsp;Dozor</span>');
    expect(html.match(/<img /g)).toHaveLength(1);
    expect(html).toContain(`<html lang="${mail.locale}">`);
    expect(html).not.toMatch(/<script|<b>/);
  });

  it('the code is shown large (mails/code), a reset link is the button with its value escaped, a token without a link is escaped text', () => {
    const code = renderAuthHtml(MAILS[0] as AuthMail, BRAND) ?? '';
    expect(code).toContain('>Ваш код</h1>');
    expect(code).toContain('font-size:38px;line-height:1.2;font-weight:600;letter-spacing:.08em;color:#24262c;">123456</p>');
    const reset = renderAuthHtml(MAILS[4] as AuthMail, BRAND) ?? '';
    expect(reset).toContain(`<a href="${BRAND}/reset#token=t2&amp;x=1" style="display:inline-block;`);
    expect(reset).toContain('>Set a new password</a>');
    const token = renderAuthHtml(MAILS[5] as AuthMail, BRAND) ?? '';
    expect(token).toContain('Код для сброса: &lt;script&gt;t3&lt;/script&gt;');
    expect(token).not.toContain('Задать новый пароль</a>');
    // a sign-up attempt without a reset link has no button
    expect(renderAuthHtml(MAILS[3] as AuthMail, BRAND)).not.toContain('Reset the password</a>');
    expect(renderAuthHtml(MAILS[2] as AuthMail, BRAND)).toContain(`<a href="${BRAND}/reset#token=t1"`);
  });

  it('without PUBLIC_URL (or with one that is not an https origin) the mail is plain text only, as before', async () => {
    const t = transport();
    await createAuthMailer(t.transport, logger).deliver(MAILS[0] as AuthMail);
    await createAuthMailer(t.transport, logger, 'http://app.dozor.example').deliver(MAILS[0] as AuthMail);
    expect(t.sent.map((m) => m.html)).toEqual([undefined, undefined]);
    expect(t.sent[0]).not.toHaveProperty('html');
  });
});

describe('the sign-in core wires PUBLIC_URL as the brand origin (T-485)', () => {
  const database = { models: {}, close: () => Promise.resolve() } as unknown as ApiDatabase;

  async function sentWith(env: Readonly<Record<string, string>>): Promise<MailMessage[]> {
    const settings = authSettingsFromEnv({ SMTP_URL: 'smtp://smtp.example.com:587', MAIL_FROM: 'noreply@mail.dozor.example', ...env });
    if (settings.smtp === null) throw new Error('the test settings have SMTP');
    const sent: MailMessage[] = [];
    const mail = defineMailModule(settings.smtp, () => ({
      send: (message: MailMessage): Promise<SendResult> => {
        sent.push(message);
        return Promise.resolve({ status: 'sent', messageId: message.messageId, kind: message.kind });
      },
      close: () => Promise.resolve(),
    }));
    const app = await createApi({
      database,
      keyring: parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`),
      logger,
      modules: [
        { name: 'mail', module: mail },
        { name: 'auth-core', module: defineAuthCore({ settings, mail, sessionEvents: { sessionEnded: () => undefined } }) },
      ],
      limits: { address: { limit: 1000, windowMs: 60_000 }, caller: { limit: 1000, windowMs: 60_000 } },
    });
    try {
      await deliveryOf(app.get<AuthMailer>(AUTH_MAIL, { strict: false }))(MAILS[0] as AuthMail);
    } finally {
      await app.close();
    }
    return sent;
  }

  it('with PUBLIC_URL the mail has the layout on it; without, plain text only', async () => {
    const [branded] = await sentWith({ PUBLIC_URL: 'https://app.dozor.example' });
    expect(branded?.html).toContain(`<img src="https://app.dozor.example${BRAND_FOOTER_PATH}" width="22"`);
    expect(branded?.text).toBe(renderAuthMail(MAILS[0] as AuthMail).text);
    const [plain] = await sentWith({});
    expect(plain?.html).toBeUndefined();
  });
});
