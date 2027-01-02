// Text of the letter of an invite (moved from the API with T-251): Russian first, English for `en`. The company name goes into the body
// only (never a header). The token is shown in the link only; without PUBLIC_URL the letter carries the invite code itself.
import { dateOf, mailValue } from '@dozor/core/notify';
import { renderMail } from '@dozor/mailer/layout';

export type InviteLocale = 'ru' | 'en';

export interface InviteLetterFacts {
  /** The name of the company as its admins wrote it. */
  readonly orgName: string;
  readonly expiresAtMs: number;
  readonly locale: InviteLocale;
  /** Decrypted at send time, never logged, never stored. */
  readonly token: string;
}

/**
 * The link the web app opens (`/invites/accept#token=`, apps/web auth feature); the token sits in the fragment: it never reaches a server
 * request line, Referer or access log. Null without PUBLIC_URL.
 */
export function inviteLink(publicUrl: string | null, token: string): string | null {
  return publicUrl === null ? null : `${publicUrl}/invites/accept#token=${encodeURIComponent(token)}`;
}

export function renderInviteMail(letter: InviteLetterFacts, publicUrl: string | null): { subject: string; text: string } {
  const ru = letter.locale === 'ru';
  const { token } = letter;
  const link = inviteLink(publicUrl, token) ?? (ru ? `Код приглашения: ${token}` : `Invite code: ${token}`);
  const until = new Date(letter.expiresAtMs).toISOString().slice(0, 10);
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

const INVITE_WORDS: Readonly<Record<InviteLocale, { heading: (company: string) => string; lead: string; until: string; accept: string; note: string; untilDate: (date: string) => string }>> = {
  ru: {
    heading: (company) => `Вас пригласили в ${company}`,
    lead: 'Компания следит за своими сервисами в Dozor. Здесь видно, что работает, и приходят алерты, когда что-то сломалось',
    until: 'Ссылка работает',
    accept: 'Принять приглашение',
    note: 'Не ждали приглашения? Просто удалите письмо',
    untilDate: (date) => `до ${date}`,
  },
  en: {
    heading: (company) => `You are invited to ${company}`,
    lead: 'The company watches its services with Dozor. You see what is working and get alerts when something breaks',
    until: 'The link works',
    accept: 'Accept the invite',
    note: 'Did not expect this? Just delete the email',
    untilDate: (date) => `until ${date}`,
  },
};

/**
 * T-557: the HTML part of the letter in the layout of mails/invite: the company, what Dozor is, until when the link works (a date, UTC) and
 * one button to the link; the text part stays renderInviteMail's. Null without PUBLIC_URL (the letter then carries the code, as text).
 */
export function inviteMailHtml(letter: InviteLetterFacts, publicUrl: string | null, nowMs: number, maxBytes: number): string | null {
  const link = inviteLink(publicUrl, letter.token);
  if (link === null) return null;
  const w = INVITE_WORDS[letter.locale];
  const company = mailValue(letter.orgName) ?? 'Dozor';
  const until = w.untilDate(dateOf(letter.expiresAtMs, nowMs, 'UTC', letter.locale));
  const { subject } = renderInviteMail(letter, publicUrl);
  return renderMail(
    {
      lang: letter.locale,
      subject,
      preheader: `${w.until} ${until}`,
      heading: w.heading(company),
      lead: [w.lead],
      facts: [{ label: w.until, value: until }],
      button: { label: w.accept, href: link },
      footer: [w.note],
    },
    { origin: publicUrl, maxBytes },
  );
}
