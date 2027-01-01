// The one layout of every Dozor mail (T-557, DZ-41; design_handoffs/dozor-next/mails). No dark header any more: a 22 px mark and the
// word Dozor (or the name of the company, for a status page), then in this order: a label, the heading as a sentence, what happened, the
// facts, one button, a small note, and a footer that says why the mail came. Tables and inline styles only, at most 600 px wide.
// Owner decision: no "Take it" button in a mail, mail filters open links on their own; taking is on the incident page.
// Every value is text and is escaped here; only `bodyHtml` (a tenant template the caller already sanitised) goes in as it is.
// A link goes in only when it is an absolute https URL (http only on a loopback host): anything else leaves the button out, so a mail
// without PUBLIC_URL has no button and still goes. The text part is made from the same content (mailText), so both parts say the same
// and both carry the link.
import { BRAND_FOOTER_PATH, type BrandLang, brandOrigin, escapeHtml } from './index.ts';

export type MailTone = 'danger' | 'warning' | 'ok';

export interface MailFact {
  readonly label: string;
  readonly value: string;
}

export interface MailLink {
  readonly label: string;
  /** An absolute https URL (http only on a loopback host); anything else: the link is left out. */
  readonly href: string | null | undefined;
}

export interface MailContent {
  /** The language of the mail (the html lang attribute); absent: not known, no attribute. */
  readonly lang?: BrandLang | undefined;
  /** The subject, as the title of the document. */
  readonly subject: string;
  /** The first hidden line, shown by the inbox next to the subject. */
  readonly preheader?: string | null | undefined;
  /** Who writes: absent or null, the Dozor mark and word; a name, that name only (a status page of a company writes as the company). */
  readonly sender?: string | null | undefined;
  readonly badge?: { readonly text: string; readonly tone: MailTone } | null | undefined;
  readonly heading?: string | null | undefined;
  /** What happened: one paragraph per item; a line break inside an item stays one (<br>). */
  readonly lead?: readonly string[] | undefined;
  /** HTML the caller made safe (a sanitised tenant template), after the lead. */
  readonly bodyHtml?: string | null | undefined;
  /** A code to type in, shown large. */
  readonly code?: string | null | undefined;
  readonly facts?: readonly MailFact[] | undefined;
  readonly button?: MailLink | null | undefined;
  /** A small line under the button. */
  readonly note?: string | null | undefined;
  /** Why the mail came, one line each. */
  readonly footer?: readonly string[] | undefined;
  /** Links of the footer (settings, unsubscribe). */
  readonly footerLinks?: readonly MailLink[] | undefined;
  /** The last line of the footer, e.g. "Работает на Dozor". */
  readonly poweredBy?: string | null | undefined;
}

export interface RenderMailOptions {
  /** PUBLIC_URL of the web app (see brandOrigin): the origin of the mark. Not usable: no HTML part (null). */
  readonly origin: string | null | undefined;
  /** The whole document must not be larger than this many UTF-8 bytes (the mailer's maxBodyBytes); larger: null. */
  readonly maxBytes?: number | undefined;
}

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** The URL as it may go into a mail, or null: absolute https, http only on a loopback host, no user info. */
export function mailHref(value: unknown): string | null {
  if (typeof value !== 'string' || value === '' || value.length > 2_000) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.username !== '' || url.password !== '') return null;
  if (url.protocol === 'https:') return url.href;
  return url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname) ? url.href : null;
}

/** The colours of mails/ (design_handoffs/dozor-next). */
export const MAIL_COLOURS = {
  page: '#f4f4f7',
  card: '#ffffff',
  text: '#24262c',
  muted: '#595d6c',
  rule: '#e4e4ea',
  button: '#5f54a3',
  buttonText: '#ffffff',
  danger: { background: '#fcebe9', text: '#a8322b' },
  warning: { background: '#fdf2da', text: '#7d5200' },
  ok: { background: '#efedf8', text: '#5f54a3' },
} as const;

const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
/** Fills the rest of the preview line of an inbox, so it never shows the text of the mail after the preheader. */
const PREHEADER_FILL = '&#847;&zwnj;&nbsp;'.repeat(40);

/** One line: line breaks and other control characters become spaces (a value never makes a line of its own). */
function line(value: string): string {
  return value.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim();
}

const present = (value: string | null | undefined): value is string => typeof value === 'string' && line(value) !== '';

/** The lines of a paragraph of the lead: a line break stays one (LF, CRLF or CR), blank lines are left out. */
function paragraphLines(value: string): string[] {
  return value.split(/\r\n?|\n/).map(line).filter((l) => l !== '');
}

const FACT = /^([^:\p{Cc}]{1,40}): (\S.*)$/u;

/**
 * A plain text of fixed lines as the parts of the layout: a single block whose every line is `Label: value` (a notice: schedule, shift,
 * threshold) becomes facts; anything else stays paragraphs, one per block, its line breaks kept. A line with a link stays text.
 */
export function textParts(body: string): { lead: string[]; facts: MailFact[] } {
  const blocks = body
    .replace(/\r\n?/g, '\n')
    .split(/\n[ \t]*\n/)
    .map((b) => b.trim())
    .filter((b) => b !== '');
  const [only] = blocks;
  if (blocks.length === 1 && only !== undefined) {
    const lines = paragraphLines(only);
    const facts = lines.map((l) => FACT.exec(l)).map((m) => (m === null || /https?:/i.test(m[0]) ? null : { label: m[1] ?? '', value: m[2] ?? '' }));
    if (facts.every((f) => f !== null)) return { lead: [], facts };
  }
  return { lead: blocks, facts: [] };
}

function text(value: string): string {
  return escapeHtml(line(value));
}

function linksOf(links: readonly MailLink[] | undefined): { label: string; href: string }[] {
  return (links ?? []).flatMap((l) => {
    const href = mailHref(l.href);
    return href === null || !present(l.label) ? [] : [{ label: l.label, href }];
  });
}

function senderRow(content: MailContent, origin: string): string {
  if (present(content.sender)) return `<tr><td style="padding:26px 32px 0;"><span style="font-size:17px;font-weight:600;color:${MAIL_COLOURS.text};">${text(content.sender)}</span></td></tr>`;
  const mark = escapeHtml(`${origin}${BRAND_FOOTER_PATH}`);
  return (
    `<tr><td style="padding:26px 32px 0;"><img src="${mark}" width="22" height="22" alt="" style="display:inline-block;width:22px;height:22px;vertical-align:middle;border:0;">` +
    `<span style="font-size:16px;font-weight:600;color:${MAIL_COLOURS.text};vertical-align:middle;">&nbsp;Dozor</span></td></tr>`
  );
}

function mainCell(content: MailContent): string {
  const parts: string[] = [];
  if (content.badge && present(content.badge.text)) {
    const tone = MAIL_COLOURS[content.badge.tone];
    parts.push(
      `<span style="display:inline-block;padding:4px 11px;border-radius:7px;background-color:${tone.background};color:${tone.text};font-size:14px;line-height:20px;font-weight:600;">${text(content.badge.text)}</span>`,
      '<div style="height:13px;line-height:13px;font-size:0;">&nbsp;</div>',
    );
  }
  if (present(content.heading)) {
    parts.push(`<h1 style="margin:0 0 9px;font-size:25px;line-height:1.28;font-weight:600;letter-spacing:-.01em;color:${MAIL_COLOURS.text};">${text(content.heading)}</h1>`);
  }
  for (const paragraph of (content.lead ?? []).filter(present)) {
    parts.push(`<p style="margin:0 0 18px;font-size:16px;line-height:1.5;font-weight:400;color:${MAIL_COLOURS.text};">${paragraphLines(paragraph).map(text).join('<br>')}</p>`);
  }
  if (present(content.bodyHtml)) {
    parts.push(`<div style="margin:0 0 18px;font-size:16px;line-height:1.5;color:${MAIL_COLOURS.text};">\n${content.bodyHtml}\n</div>`);
  }
  if (present(content.code)) {
    parts.push(`<p style="margin:0 0 18px;font-size:38px;line-height:1.2;font-weight:600;letter-spacing:.08em;color:${MAIL_COLOURS.text};">${text(content.code)}</p>`);
  }
  const facts = (content.facts ?? []).filter((f) => present(f.label) && present(f.value));
  if (facts.length > 0) {
    const cell = `border-top:1px solid ${MAIL_COLOURS.rule};font-size:15px;line-height:1.45;`;
    const rows = facts
      .map(
        (f) =>
          `<tr><td width="38%" valign="top" style="padding:10px 12px 10px 0;${cell}color:${MAIL_COLOURS.muted};">${text(f.label)}</td>` +
          `<td valign="top" style="padding:10px 0;${cell}color:${MAIL_COLOURS.text};">${text(f.value)}</td></tr>`,
      )
      .join('');
    parts.push(`<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;margin:0 0 22px;">${rows}</table>`);
  }
  const [button] = linksOf(content.button ? [content.button] : []);
  if (button !== undefined) {
    parts.push(
      `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 20px;"><tr><td bgcolor="${MAIL_COLOURS.button}" style="border-radius:9px;">` +
        `<a href="${escapeHtml(button.href)}" style="display:inline-block;padding:13px 22px;font-size:16px;line-height:20px;font-weight:600;color:${MAIL_COLOURS.buttonText};text-decoration:none;">${text(button.label)}</a></td></tr></table>`,
    );
  }
  if (present(content.note)) {
    parts.push(`<p style="margin:0 0 18px;font-size:14px;line-height:1.5;font-weight:400;color:${MAIL_COLOURS.muted};">${text(content.note)}</p>`);
  }
  return `<tr><td style="padding:24px 32px 6px;">${parts.join('')}</td></tr>`;
}

function footerRow(content: MailContent): string {
  const lines = (content.footer ?? []).filter(present).map(text);
  for (const link of linksOf(content.footerLinks)) {
    lines.push(`<a href="${escapeHtml(link.href)}" style="color:${MAIL_COLOURS.muted};text-decoration:underline;">${text(link.label)}</a>`);
  }
  if (present(content.poweredBy)) lines.push(text(content.poweredBy));
  if (lines.length === 0) return '';
  return `<tr><td style="padding:16px 32px 24px;border-top:1px solid ${MAIL_COLOURS.rule};font-size:13px;line-height:1.55;color:${MAIL_COLOURS.muted};">${lines.join('<br>')}</td></tr>`;
}

/** The HTML part of a mail in the layout of mails/, or null: no usable origin, or larger than `maxBytes`. */
export function renderMail(content: MailContent, options: RenderMailOptions): string | null {
  const origin = brandOrigin(options.origin);
  if (origin === null) return null;
  const lang = content.lang === 'en' || content.lang === 'ru' ? ` lang="${content.lang}"` : '';
  const preheader = present(content.preheader) ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${text(content.preheader)}${PREHEADER_FILL}</div>` : '';
  const html = [
    '<!DOCTYPE html>',
    `<html${lang}>`,
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="color-scheme" content="light">',
    '<meta name="supported-color-schemes" content="light">',
    `<title>${text(content.subject)}</title>`,
    '</head>',
    `<body style="margin:0;padding:0;background-color:${MAIL_COLOURS.page};">`,
    ...(preheader === '' ? [] : [preheader]),
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:${MAIL_COLOURS.page};"><tr><td align="center" style="padding:24px 12px;">`,
    `<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;background-color:${MAIL_COLOURS.card};border-collapse:separate;border-radius:14px;font-family:${FONT};text-align:left;">` +
      senderRow(content, origin) +
      mainCell(content) +
      footerRow(content) +
      '</table>',
    '</td></tr></table>',
    '</body>',
    '</html>',
  ].join('\n');
  if (options.maxBytes !== undefined && Buffer.byteLength(html, 'utf8') > options.maxBytes) return null;
  return html;
}

/**
 * The text part of the same content: the label, the heading, what happened, the facts as `label: value`, the button as `label: URL`,
 * the note, then the footer under `--`. A fact or link that the HTML leaves out is left out here too. `bodyHtml` has no text form: the
 * caller gives its own text in `lead` when it wants one.
 */
export function mailText(content: MailContent): string {
  const blocks: string[] = [];
  const head = [content.badge?.text, content.heading].filter(present).map(line);
  if (head.length > 0) blocks.push(head.join('\n'));
  for (const paragraph of (content.lead ?? []).filter(present)) blocks.push(paragraphLines(paragraph).join('\n'));
  if (present(content.code)) blocks.push(line(content.code));
  const facts = (content.facts ?? []).filter((f) => present(f.label) && present(f.value));
  if (facts.length > 0) blocks.push(facts.map((f) => `${line(f.label)}: ${line(f.value)}`).join('\n'));
  const [button] = linksOf(content.button ? [content.button] : []);
  if (button !== undefined) blocks.push(`${line(button.label)}: ${button.href}`);
  if (present(content.note)) blocks.push(line(content.note));
  const footer = [...(content.footer ?? []).filter(present).map(line), ...linksOf(content.footerLinks).map((l) => `${line(l.label)}: ${l.href}`)];
  if (present(content.poweredBy)) footer.push(line(content.poweredBy));
  if (footer.length > 0) blocks.push(`--\n${footer.join('\n')}`);
  return blocks.join('\n\n');
}
