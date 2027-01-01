// T-557: every mail moves to renderMail (mail.ts, the layout of design_handoffs/dozor-next/mails: no header image); brandedHtml is the
// older layout of T-485, kept while a caller still uses it.
// The branded HTML part of every Dozor mail (T-485, owner decision 2026-12-24). One small email-safe layout: tables and inline styles,
// at most 600 px wide, dark text on a light card. Header: the image email-header-1200x200.png shown 600 wide (alt "Dozor"); footer:
// email-footer-mark-36.png shown 18 wide and the word "Dozor". The images are absolute HTTPS URLs on PUBLIC_URL (published by T-483):
// never base64, never CID (this mailer has no attachments), never a relative URL. Without a usable origin there is no HTML part at all and
// the mail goes as plain text, as before.
// The text part of a mail stays the caller's; `textToHtml` turns that same text into escaped paragraphs, so both parts say the same.
// Nothing a person or a tenant wrote is read as markup here: every text is escaped; only HTML the caller already sanitised (the tenant
// template of an alert, core renderTemplate) goes in as it is, as the body.

/** Path of the header image on PUBLIC_URL (1200x200, shown 600x100). */
export const BRAND_HEADER_PATH = '/brand/email-header-1200x200.png';
/** Path of the footer mark on PUBLIC_URL (36x36, shown 18x18). */
export const BRAND_FOOTER_PATH = '/brand/email-footer-mark-36.png';

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * The origin the images are loaded from, or null when the value cannot be one: an origin only (no path, query, fragment or user), https;
 * http only on a loopback host (a development stand). The rule of PUBLIC_URL in the API and the worker.
 */
export function brandOrigin(value: unknown): string | null {
  if (typeof value !== 'string' || value === '') return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.origin !== value) return null;
  if (url.protocol === 'https:') return url.origin;
  return url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname) ? url.origin : null;
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&#39;'));
}

const COLOURS = {
  page: '#f4f4f7',
  card: '#ffffff',
  /** brand background (#161826): behind the header image, so a blocked image shows the alt text on the brand colour */
  brand: '#161826',
  brandText: '#e9e9ed',
  /** the mark on light (#292b31) and the signal of the light theme (#796cbf), brand README */
  text: '#292b31',
  link: '#796cbf',
  muted: '#595d6c',
  rule: '#e4e4ea',
} as const;
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

// http(s) links only; the characters that end a sentence are not part of the link
const LINK = /https?:\/\/[^\s<>"'«»]+/g;
const TRAILING = /[.,;:!?)\]}]+$/;

function linkify(line: string): string {
  let out = '';
  let last = 0;
  for (const match of line.matchAll(LINK)) {
    const start = match.index;
    const url = match[0].replace(TRAILING, '');
    if (url.length <= 'https://'.length) continue;
    out += escapeHtml(line.slice(last, start));
    const href = escapeHtml(url);
    out += `<a href="${href}" style="color:${COLOURS.link};text-decoration:underline;word-break:break-all;">${href}</a>`;
    last = start + url.length;
  }
  return out + escapeHtml(line.slice(last));
}

/**
 * Plain text as HTML: escaped, a blank line separates paragraphs, a single line break stays one (<br>), http(s) links become <a>, a
 * paragraph of exactly `---` becomes a rule. Line ends CRLF, CR and LF alike.
 */
export function textToHtml(text: string): string {
  const paragraphs = text
    .replace(/\r\n?/g, '\n')
    .split(/\n[ \t]*\n/)
    .map((p) => p.replace(/^\n+|\n+$/g, ''))
    .filter((p) => p.trim() !== '');
  return paragraphs
    .map((p) =>
      p.trim() === '---'
        ? `<hr style="border:0;border-top:1px solid ${COLOURS.rule};margin:16px 0;">`
        : `<p style="margin:0 0 16px;">${p.split('\n').map(linkify).join('<br>')}</p>`,
    )
    .join('\n');
}

export type BrandLang = 'ru' | 'en';

export interface BrandedHtmlInput {
  /** PUBLIC_URL of the web app; see brandOrigin. */
  readonly origin: string | null | undefined;
  /** The language of the mail (the html lang attribute); absent: not known, no attribute. */
  readonly lang?: BrandLang | undefined;
  /** The subject, as the title of the document (escaped). */
  readonly title: string;
  /** The body as HTML the caller made safe: textToHtml of the text, or a sanitised tenant template. */
  readonly bodyHtml: string;
  /** The whole document must not be larger than this many UTF-8 bytes (the mailer's maxBodyBytes); larger: null. */
  readonly maxBytes?: number | undefined;
}

/** The HTML part of a mail in the Dozor layout, or null: no usable origin, or larger than `maxBytes`. */
export function brandedHtml(input: BrandedHtmlInput): string | null {
  const origin = brandOrigin(input.origin);
  if (origin === null) return null;
  const lang = input.lang === 'en' || input.lang === 'ru' ? ` lang="${input.lang}"` : '';
  const header = escapeHtml(`${origin}${BRAND_HEADER_PATH}`);
  const footer = escapeHtml(`${origin}${BRAND_FOOTER_PATH}`);
  const html = [
    '<!DOCTYPE html>',
    `<html${lang}>`,
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="color-scheme" content="light">',
    '<meta name="supported-color-schemes" content="light">',
    `<title>${escapeHtml(input.title)}</title>`,
    '</head>',
    `<body style="margin:0;padding:0;background-color:${COLOURS.page};">`,
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:${COLOURS.page};">`,
    '<tr><td align="center" style="padding:24px 12px;">',
    `<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;background-color:${COLOURS.card};border-collapse:collapse;">`,
    `<tr><td style="background-color:${COLOURS.brand};padding:0;font-size:0;line-height:0;">`,
    `<img src="${header}" width="600" height="100" alt="Dozor" style="display:block;width:100%;max-width:600px;height:auto;border:0;outline:none;text-decoration:none;color:${COLOURS.brandText};font-family:${FONT};font-size:24px;line-height:32px;">`,
    '</td></tr>',
    `<tr><td style="padding:28px 32px 12px;font-family:${FONT};font-size:15px;line-height:1.55;color:${COLOURS.text};">`,
    input.bodyHtml,
    '</td></tr>',
    `<tr><td style="padding:16px 32px 24px;border-top:1px solid ${COLOURS.rule};font-family:${FONT};font-size:12px;line-height:18px;color:${COLOURS.muted};">`,
    `<img src="${footer}" width="18" height="18" alt="" style="display:inline-block;width:18px;height:18px;vertical-align:middle;border:0;">`,
    '&nbsp;<span style="vertical-align:middle;">Dozor</span>',
    '</td></tr>',
    '</table>',
    '</td></tr>',
    '</table>',
    '</body>',
    '</html>',
  ].join('\n');
  if (input.maxBytes !== undefined && Buffer.byteLength(html, 'utf8') > input.maxBytes) return null;
  return html;
}

/** The HTML part of a plain-text mail: its text as paragraphs in the layout (see brandedHtml); undefined when there is none. */
export function brandedTextHtml(input: Omit<BrandedHtmlInput, 'bodyHtml'> & { readonly text: string }): string | undefined {
  return brandedHtml({ ...input, bodyHtml: textToHtml(input.text) }) ?? undefined;
}

// T-557: the layout of design_handoffs/dozor-next/mails (renderMail, mailText). brandedHtml above stays for the callers not yet moved.
export * from './mail.ts';
