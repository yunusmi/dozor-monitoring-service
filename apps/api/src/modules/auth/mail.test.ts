// T-485: the branded HTML part of sign-in mail. No mail server: the transport keeps what it is given.
import { BRAND_FOOTER_PATH, BRAND_HEADER_PATH } from '@dozor/mailer/layout';
import type { MailMessage, SendResult } from '@dozor/mailer/mailer';
import { describe, expect, it } from 'vitest';
import { createLogger } from '../../app/logger.ts';
import { type AuthMail, createAuthMailer, renderAuthHtml, renderAuthMail } from './mail.ts';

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

describe('sign-in mail: the branded HTML part (T-485)', () => {
  it.each(MAILS.map((mail) => [`${mail.kind} ${mail.locale}`, mail] as const))('%s: brand images on PUBLIC_URL, the text unchanged', async (_name, mail) => {
    const t = transport();
    await createAuthMailer(t.transport, logger, BRAND).deliver(mail);
    const [sent] = t.sent;
    expect(sent?.text).toBe(renderAuthMail(mail).text);
    expect(sent?.subject).toBe(renderAuthMail(mail).subject);
    const html = sent?.html ?? '';
    expect(html).toContain(`<img src="${BRAND}${BRAND_HEADER_PATH}" width="600" height="100" alt="Dozor"`);
    expect(html).toContain(`<img src="${BRAND}${BRAND_FOOTER_PATH}" width="18" height="18" alt=""`);
    expect(html.match(/<img /g)).toHaveLength(2);
    expect(html).toContain(`<html lang="${mail.locale}">`);
    expect(html).not.toMatch(/<script|<b>/);
  });

  it('the code is in the body, a reset link is a link with its value escaped', () => {
    expect(renderAuthHtml(MAILS[0] as AuthMail, BRAND)).toContain('Ваш код подтверждения: 123456');
    const reset = renderAuthHtml(MAILS[4] as AuthMail, BRAND) ?? '';
    expect(reset).toContain(`<a href="${BRAND}/reset#token=t2&amp;x=1"`);
    expect(renderAuthHtml(MAILS[5] as AuthMail, BRAND)).toContain('&lt;script&gt;t3&lt;/script&gt;');
  });

  it('without PUBLIC_URL (or with one that is not an https origin) the mail is plain text only, as before', async () => {
    const t = transport();
    await createAuthMailer(t.transport, logger).deliver(MAILS[0] as AuthMail);
    await createAuthMailer(t.transport, logger, 'http://app.dozor.example').deliver(MAILS[0] as AuthMail);
    expect(t.sent.map((m) => m.html)).toEqual([undefined, undefined]);
    expect(t.sent[0]).not.toHaveProperty('html');
  });
});
