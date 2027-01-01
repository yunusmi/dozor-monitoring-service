// The mail of a notice (T-557): swap notices, the digest, shift reminders and SLO burn alerts in the layout of mails/ (shift, digest):
// the subject as the heading, the facts of the notice, one button to the page of the panel it is about and why the mail came. The texts
// stay those of notifier/oncall texts.ts; the text part is that text with the link of the button under it. Without PUBLIC_URL: plain
// text only, as before.
import { type TextLocale, textLocaleOf } from '@dozor/core/notify';
import { brandOrigin, type MailContent, mailHref, renderMail, textParts } from '@dozor/mailer/layout';
import { EMAIL_BODY_LIMIT } from '../core/params.ts';

type NoticeKind = 'swap' | 'digest' | 'shift_reminder' | 'slo_burn';

interface NoticeWords {
  readonly button: Readonly<Record<NoticeKind, string>>;
  readonly why: Readonly<Record<NoticeKind, string>>;
  readonly channel: string;
  readonly settings: string;
  readonly slo: string;
}

const WORDS: Readonly<Record<TextLocale, NoticeWords>> = {
  ru: {
    button: { swap: 'Открыть дежурства', digest: 'Открыть обзор', shift_reminder: 'Проверить телефон', slo_burn: 'Открыть SLO' },
    why: {
      swap: 'Вы получили письмо, потому что участвуете в обмене сменой',
      digest: 'Вы получили письмо, потому что вам приходит сводка',
      shift_reminder: 'Напоминаем перед сменой',
      slo_burn: 'Вы получили письмо, потому что вам приходят алерты SLO',
    },
    channel: 'Письмо пришло, потому что этот адрес получает письма компании',
    settings: 'Настроить письма',
    slo: 'SLO',
  },
  en: {
    button: { swap: 'Open on-call', digest: 'Open the overview', shift_reminder: 'Check the phone', slo_burn: 'Open SLOs' },
    why: {
      swap: 'You got this because you are part of this shift swap',
      digest: 'You got this because you get the digest',
      shift_reminder: 'We remind you before the shift',
      slo_burn: 'You got this because you receive SLO alerts',
    },
    channel: 'This came because this address gets the mails of the company',
    settings: 'Email settings',
    slo: 'SLO',
  },
};

/** The page of the panel a notice is about. */
const PATHS: Readonly<Record<NoticeKind, string>> = { swap: '/oncall', digest: '/', shift_reminder: '/profile', slo_burn: '/slo' };

function kindOf(event: string): NoticeKind {
  if (event === 'digest' || event === 'shift_reminder' || event === 'slo_burn') return event;
  return 'swap';
}

export interface NoticeMailInput {
  readonly subject: string;
  /** The facts below the subject (NoticeTexts.body). */
  readonly body: string;
  /** The whole plain text (NoticeTexts.text). */
  readonly text: string;
  readonly event: string;
  readonly severity: 'warning' | 'critical';
  readonly locale?: string | null | undefined;
  /** A person (their settings link), not an address of a company channel. */
  readonly person: boolean;
}

export interface LetterInput {
  readonly lang: TextLocale;
  readonly subject: string;
  /** The plain text of the letter (its words, as before T-557). */
  readonly text: string;
  /** The heading; absent: the subject. */
  readonly heading?: string;
  /** One button to a page of the panel (a path on PUBLIC_URL). */
  readonly button?: { readonly label: string; readonly path: string };
  readonly footer?: readonly string[];
}

/**
 * A letter of fixed words (account notices) in the layout of mails/: the heading, the text as paragraphs (or facts), one button; the text
 * part is the letter's text with the link of the button under it. Without a usable PUBLIC_URL: the text only, no HTML part.
 */
export function letterMail(input: LetterInput, origin: string | null | undefined): { readonly text: string; readonly html?: string } {
  const base = brandOrigin(origin);
  if (base === null) return { text: input.text };
  const href = input.button === undefined ? null : mailHref(`${base}${input.button.path}`);
  const parts = textParts(input.text);
  const content: MailContent = {
    lang: input.lang,
    subject: input.subject,
    preheader: parts.lead[0] ?? null,
    heading: input.heading ?? input.subject,
    lead: parts.lead,
    facts: parts.facts,
    button: href === null || input.button === undefined ? null : { label: input.button.label, href },
    footer: input.footer ?? [],
  };
  const text = href === null || input.button === undefined ? input.text : `${input.text}\n\n${input.button.label}: ${href}`;
  const html = renderMail(content, { origin: base, maxBytes: EMAIL_BODY_LIMIT });
  return html === null ? { text } : { text, html };
}

/** The text and HTML parts of a notice mail; `html` is absent without a usable PUBLIC_URL or when the layout is too large. */
export function noticeMail(input: NoticeMailInput, origin: string | null | undefined): { readonly text: string; readonly html?: string } {
  const base = brandOrigin(origin);
  if (base === null) return { text: input.text };
  const locale = textLocaleOf(input.locale);
  const w = WORDS[locale];
  const kind = kindOf(input.event);
  const href = mailHref(`${base}${PATHS[kind]}`);
  const parts = textParts(input.body);
  const content: MailContent = {
    lang: locale,
    subject: input.subject,
    preheader: input.body.split('\n').find((l) => l.trim() !== '') ?? null,
    badge: kind === 'slo_burn' && input.severity === 'critical' ? { text: w.slo, tone: 'danger' } : null,
    heading: input.subject,
    lead: parts.lead,
    facts: parts.facts,
    button: href === null ? null : { label: w.button[kind], href },
    footer: [input.person ? w.why[kind] : w.channel],
    footerLinks: input.person ? [{ label: w.settings, href: `${base}/profile` }] : [],
  };
  const text = href === null ? input.text : `${input.text}\n\n${w.button[kind]}: ${href}`;
  const html = renderMail(content, { origin: base, maxBytes: EMAIL_BODY_LIMIT });
  return html === null ? { text } : { text, html };
}
