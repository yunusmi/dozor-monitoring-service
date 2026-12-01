import { capCodePoints, stripUnsafe } from './sanitize.ts';
import { isValidInstant, isValidTimeZone, localParts } from './tz.ts';

// Safe message templates (mockup N5): `{{path}}`, `{{path | filter}}`, sections `{{#path}}...{{/path}}`.
// Safety by construction: the template is never evaluated as code; a variable is looked up only in a flat map
// keyed by full dotted path and only when the path is on the whitelist, so there is no object traversal and no
// prototype access. Variables appear only in text positions (never inside an HTML tag), and values are escaped.

export type TemplateChannel = 'telegram' | 'email' | 'push';
export type TemplateValue = string | number | boolean | null | undefined;
/** Flat context: keys are full dotted paths, for example `service.name`. */
export type TemplateContext = Readonly<Record<string, TemplateValue>>;

/** Variables offered by the editor of N5. Other events may pass their own list. */
export const N5_VARIABLES: readonly string[] = [
  'env.name',
  'service.name',
  'check.title',
  'check.error',
  'incident.id',
  'incident.started_at',
  'incident.regions',
  'cause',
  'oncall.telegram',
  'deploy.version',
];

export const TEMPLATE_FILTERS: readonly string[] = ['time', 'date', 'datetime'];

export const MAX_TEMPLATE_SOURCE_LENGTH = 10_000;
const MAX_DEPTH = 5;

export type TemplateErrorCode =
  | 'template.too_long'
  | 'template.unclosed_tag'
  | 'template.empty_tag'
  | 'template.bad_path'
  | 'template.unknown_variable'
  | 'template.unknown_filter'
  | 'template.unclosed_section'
  | 'template.unexpected_close'
  | 'template.mismatched_close'
  | 'template.too_deep'
  | 'template.section_filter'
  | 'template.html.tag_not_allowed'
  | 'template.html.unbalanced'
  | 'template.html.unterminated_tag'
  | 'template.html.nested_link'
  | 'template.too_many_filters'
  | 'template.render.bad_limit'
  | 'template.render.empty'
  | 'template.render.too_large'
  | 'template.html.bad_entity'
  | 'template.render.bad_time_zone'
  | 'template.render.filter_input';

export interface TemplateError {
  readonly code: TemplateErrorCode;
  /** Offset in the template source (0 for render errors). */
  readonly index: number;
  /** The variable, filter or tag name the error is about. */
  readonly name?: string;
}

type Node =
  | { readonly t: 'text'; readonly text: string; readonly index: number }
  | { readonly t: 'var'; readonly path: string; readonly filters: readonly string[]; readonly index: number }
  | { readonly t: 'section'; readonly path: string; readonly children: Node[]; readonly index: number };

const PATH = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/;

interface ParseResult {
  readonly nodes: Node[];
  readonly errors: TemplateError[];
}

function parse(source: string, allowed: ReadonlySet<string>): ParseResult {
  const errors: TemplateError[] = [];
  const root: Node[] = [];
  if (source.length > MAX_TEMPLATE_SOURCE_LENGTH) {
    return { nodes: root, errors: [{ code: 'template.too_long', index: MAX_TEMPLATE_SOURCE_LENGTH }] };
  }
  const stack: Array<{ path: string; children: Node[]; index: number }> = [];
  let current = root;
  let pos = 0;

  const checkPath = (path: string, index: number): boolean => {
    if (!PATH.test(path)) {
      errors.push({ code: 'template.bad_path', index, name: path });
      return false;
    }
    if (!allowed.has(path)) {
      errors.push({ code: 'template.unknown_variable', index, name: path });
      return false;
    }
    return true;
  };

  while (pos < source.length) {
    const open = source.indexOf('{{', pos);
    if (open === -1) {
      current.push({ t: 'text', text: source.slice(pos), index: pos });
      break;
    }
    if (open > pos) current.push({ t: 'text', text: source.slice(pos, open), index: pos });
    const close = source.indexOf('}}', open + 2);
    if (close === -1) {
      errors.push({ code: 'template.unclosed_tag', index: open });
      break;
    }
    const inner = source.slice(open + 2, close).trim();
    pos = close + 2;
    if (!inner) {
      errors.push({ code: 'template.empty_tag', index: open });
    } else if (inner.startsWith('#')) {
      const full = inner.slice(1);
      const path = (full.split('|')[0] ?? '').trim();
      if (full.includes('|')) errors.push({ code: 'template.section_filter', index: open });
      else checkPath(path, open);
      if (stack.length >= MAX_DEPTH) {
        return { nodes: root, errors: [...errors, { code: 'template.too_deep', index: open }] };
      }
      const section: Node = { t: 'section', path, children: [], index: open };
      current.push(section);
      stack.push({ path, children: current, index: open });
      current = section.children;
    } else if (inner.startsWith('/')) {
      const path = inner.slice(1).trim();
      const top = stack.pop();
      if (!top) errors.push({ code: 'template.unexpected_close', index: open, name: path });
      else {
        if (top.path !== path) errors.push({ code: 'template.mismatched_close', index: open, name: path });
        current = top.children;
      }
    } else {
      const [rawPath = '', ...rawFilters] = inner.split('|');
      const path = rawPath.trim();
      checkPath(path, open);
      const filters: string[] = [];
      for (const f of rawFilters) {
        const name = f.trim();
        if (!TEMPLATE_FILTERS.includes(name)) errors.push({ code: 'template.unknown_filter', index: open, name });
        else filters.push(name);
      }
      if (filters.length > 1) errors.push({ code: 'template.too_many_filters', index: open });
      current.push({ t: 'var', path, filters, index: open });
    }
  }
  for (const s of stack) errors.push({ code: 'template.unclosed_section', index: s.index, name: s.path });
  return { nodes: root, errors };
}

// ---- HTML in the literal part of the template (telegram, email) ----

const TELEGRAM_TAGS = new Set(['b', 'strong', 'i', 'em', 'u', 'ins', 's', 'strike', 'del', 'code', 'pre', 'blockquote', 'tg-spoiler', 'a', 'span']);
const EMAIL_TAGS = new Set(['b', 'strong', 'i', 'em', 'u', 's', 'code', 'pre', 'blockquote', 'p', 'br', 'ul', 'ol', 'li', 'a', 'h1', 'h2', 'h3']);
const VOID_TAGS = new Set(['br']);
// scheme in lower case, a host without userinfo and without entities, then an optional path
const HREF =
  /^\s+href="(?:https?|tg):\/\/[^/?#@"\s<>&\p{Cc}\p{Bidi_Control}]+(?:[/?#][^"\s<>\p{Cc}\p{Bidi_Control}]*)?"$/u;
const ENTITY = /^&(?:(amp|lt|gt|quot)|#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6}));/;

function codePointOk(cp: number): boolean {
  if (cp === 9 || cp === 10) return true;
  return cp >= 0x20 && cp <= 0x10ffff && !(cp >= 0x7f && cp <= 0x9f) && !(cp >= 0xd800 && cp <= 0xdfff);
}

/** Length of a valid entity at the start of the text, 0 when it is not one (or names a code point that does not exist). */
function entityLength(text: string): number {
  const m = ENTITY.exec(text.slice(0, 12));
  if (!m) return 0;
  if (m[2] !== undefined && !codePointOk(Number(m[2]))) return 0;
  if (m[3] !== undefined && !codePointOk(parseInt(m[3], 16))) return 0;
  return m[0].length;
}

function hrefOk(attrs: string): boolean {
  if (!HREF.test(attrs)) return false;
  // every & in the address must start a valid entity
  for (let i = attrs.indexOf('&'); i !== -1; i = attrs.indexOf('&', i + 1)) if (!entityLength(attrs.slice(i))) return false;
  return true;
}

function scanText(
  text: string,
  index: number,
  channel: 'telegram' | 'email',
  stack: string[],
  insideLink: boolean,
  errors: TemplateError[],
): void {
  const tags = channel === 'telegram' ? TELEGRAM_TAGS : EMAIL_TAGS;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '&') {
      if (!entityLength(text.slice(i))) errors.push({ code: 'template.html.bad_entity', index: index + i });
    } else if (ch === '<') {
      const end = text.indexOf('>', i);
      const next = text.indexOf('<', i + 1);
      if (end === -1 || (next !== -1 && next < end)) {
        errors.push({ code: 'template.html.unterminated_tag', index: index + i });
        return;
      }
      const raw = text.slice(i, end + 1);
      const at = index + i;
      i = end;
      const closing = /^<\/([a-z][a-z0-9-]*)>$/.exec(raw);
      if (closing) {
        const name = closing[1] ?? '';
        if (!tags.has(name) || VOID_TAGS.has(name)) errors.push({ code: 'template.html.tag_not_allowed', index: at, name });
        else if (stack.pop() !== name) errors.push({ code: 'template.html.unbalanced', index: at, name });
        continue;
      }
      const opening = /^<([a-z][a-z0-9-]*)(\s[^<>]*?)?(\/)?>$/.exec(raw);
      const name = opening?.[1] ?? '';
      const attrs = opening?.[2] ?? '';
      if (!opening || !tags.has(name)) {
        errors.push({ code: 'template.html.tag_not_allowed', index: at, name: name || raw });
        continue;
      }
      const isVoid = VOID_TAGS.has(name);
      const attrsOk =
        name === 'a'
          ? hrefOk(attrs)
          : name === 'span' && channel === 'telegram'
            ? attrs === ' class="tg-spoiler"'
            : attrs.trim() === '';
      // a slash closes nothing in HTML except on void tags: "<b/>" would stay open
      if (!attrsOk || (opening[3] && !isVoid)) {
        errors.push({ code: 'template.html.tag_not_allowed', index: at, name });
        continue;
      }
      if (name === 'a' && (insideLink || stack.includes('a'))) {
        errors.push({ code: 'template.html.nested_link', index: at, name });
        continue;
      }
      if (!isVoid) stack.push(name);
    }
  }
}

function scanHtml(nodes: readonly Node[], channel: 'telegram' | 'email', insideLink: boolean, errors: TemplateError[]): void {
  const stack: string[] = [];
  let lastIndex = 0;
  for (const n of nodes) {
    lastIndex = n.index;
    if (n.t === 'text') scanText(n.text, n.index, channel, stack, insideLink, errors);
    else if (n.t === 'section') scanHtml(n.children, channel, insideLink || stack.includes('a'), errors);
  }
  // tags must open and close inside the same section, otherwise a hidden section would break the markup
  if (stack.length) errors.push({ code: 'template.html.unbalanced', index: lastIndex, name: stack[stack.length - 1] ?? '' });
}

export interface ValidateOptions {
  readonly channel: TemplateChannel;
  /** Defaults to the variables of N5. */
  readonly variables?: readonly string[];
}

/** Check before saving a template. An empty list means the template is safe to store and render. */
export function validateTemplate(source: string, options: ValidateOptions): TemplateError[] {
  const { nodes, errors } = parse(source, new Set(options.variables ?? N5_VARIABLES));
  if (options.channel !== 'push') scanHtml(nodes, options.channel, false, errors);
  return errors;
}

// ---- rendering ----

export interface RenderOptions extends ValidateOptions {
  /** Zone of the `time`, `date` and `datetime` filters (the zone of the company or the recipient). */
  readonly timeZone: string;
  /**
   * Size limit, required (the product has not fixed the numbers for email and push):
   * telegram: visible characters (UTF-16 units, tags not counted), the text is cut;
   * email: UTF-8 bytes of the rendered body, a larger body is an error;
   * push: UTF-8 bytes of the text as escaped in the JSON payload, the text is cut.
   */
  readonly limit: number;
  /** Longest value of one variable in code points; longer values are cut with an ellipsis. */
  readonly maxValueLength: number;
}

export type RenderResult =
  | { readonly ok: true; readonly text: string; readonly truncated: boolean }
  | { readonly ok: false; readonly errors: readonly TemplateError[] };

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&#39;'));
}

const pad = (n: number): string => String(n).padStart(2, '0');

function applyFilter(name: string, value: TemplateValue, timeZone: string): string | null {
  if (typeof value !== 'number' || !isValidInstant(value)) return null;
  const p = localParts(value, timeZone);
  const date = `${p.year}-${pad(p.month)}-${pad(p.day)}`;
  const time = `${pad(p.hour)}:${pad(p.minute)}`;
  return name === 'time' ? time : name === 'date' ? date : `${date} ${time}`;
}

function truthy(v: TemplateValue): boolean {
  return v !== undefined && v !== null && v !== false && v !== '';
}

function valueText(raw: TemplateValue, maxValueLength: number): string {
  if (typeof raw === 'string') return capCodePoints(stripUnsafe(raw, true), maxValueLength);
  if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw);
  return '';
}

function renderNodes(
  nodes: readonly Node[],
  ctx: TemplateContext,
  escape: (s: string) => string,
  o: { timeZone: string; maxValueLength: number },
  errors: TemplateError[],
): string {
  let out = '';
  for (const n of nodes) {
    if (n.t === 'text') out += n.text;
    else if (n.t === 'section') {
      if (Object.hasOwn(ctx, n.path) && truthy(ctx[n.path])) out += renderNodes(n.children, ctx, escape, o, errors);
    } else {
      const raw = Object.hasOwn(ctx, n.path) ? ctx[n.path] : undefined;
      let text = valueText(raw, o.maxValueLength);
      const filter = n.filters[0];
      if (filter !== undefined && raw !== undefined && raw !== null) {
        const f = applyFilter(filter, raw, o.timeZone);
        if (f === null) {
          errors.push({ code: 'template.render.filter_input', index: n.index, name: filter });
          text = '';
        } else text = f;
      }
      out += escape(text);
    }
  }
  return out;
}

const HTML_TOKEN = /<\/?[a-z][a-z0-9-]*(?:\s[^<>]*)?\/?>|&(?:[a-zA-Z]+|#\d+|#[xX][0-9a-fA-F]+);|[\s\S]/gu;

/**
 * Truncates rendered HTML to `limit` visible characters (UTF-16 units, tags count 0, an entity counts 1)
 * without cutting a tag, an entity or a surrogate pair; open tags are closed and an ellipsis is added.
 * Linear in the size of the text. The input is the output of the renderer (validated tags, escaped values).
 */
export function truncateRenderedHtml(html: string, limit: number): { text: string; truncated: boolean } {
  const tokens = html.match(HTML_TOKEN) ?? [];
  const cost = (t: string): number => (t.length > 1 && t.startsWith('<') ? 0 : t.length > 1 && t.startsWith('&') ? 1 : t.length);
  let total = 0;
  for (const t of tokens) total += cost(t);
  if (total <= limit) return { text: html, truncated: false };
  const budget = Math.max(0, limit - 1);
  const open: string[] = [];
  let out = '';
  let used = 0;
  for (const t of tokens) {
    const c = cost(t);
    if (c > 0 && used + c > budget) break;
    used += c;
    out += t;
    const tag = /^<(\/)?([a-z][a-z0-9-]*)/.exec(t);
    if (tag && t.startsWith('<') && t.length > 1) {
      if (tag[1]) open.pop();
      else if (!VOID_TAGS.has(tag[2] ?? '')) open.push(tag[2] ?? '');
    }
  }
  out += '…';
  while (open.length) out += `</${open.pop() ?? ''}>`;
  return { text: out, truncated: true };
}

function utf8Cost(cp: number): number {
  return cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
}

/** Bytes a character takes inside a JSON string literal in UTF-8. */
function jsonCost(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0;
  if (cp === 0x22 || cp === 0x5c || cp === 8 || cp === 9 || cp === 10 || cp === 12 || cp === 13) return 2;
  if (cp < 0x20) return 6;
  return utf8Cost(cp);
}

function truncatePush(text: string, limit: number): { text: string; truncated: boolean } {
  const chars = Array.from(text);
  let total = 0;
  for (const c of chars) total += jsonCost(c);
  if (total <= limit) return { text, truncated: false };
  const budget = limit - utf8Cost(0x2026);
  let used = 0;
  let out = '';
  for (const c of chars) {
    const k = jsonCost(c);
    if (used + k > budget) break;
    used += k;
    out += c;
  }
  return { text: `${out}…`, truncated: true };
}

function utf8Length(text: string): number {
  let n = 0;
  for (const c of text) n += utf8Cost(c.codePointAt(0) ?? 0);
  return n;
}

/** Validates and renders. Unknown variables and broken markup are errors, never silently printed. */
export function renderTemplate(source: string, context: TemplateContext, options: RenderOptions): RenderResult {
  const allowed = new Set(options.variables ?? N5_VARIABLES);
  const { nodes, errors } = parse(source, allowed);
  if (options.channel !== 'push') scanHtml(nodes, options.channel, false, errors);
  if (!isValidTimeZone(options.timeZone)) errors.push({ code: 'template.render.bad_time_zone', index: 0 });
  if (!Number.isInteger(options.limit) || options.limit < 1) errors.push({ code: 'template.render.bad_limit', index: 0 });
  if (!Number.isInteger(options.maxValueLength) || options.maxValueLength < 1) errors.push({ code: 'template.render.bad_limit', index: 0, name: 'maxValueLength' });
  if (errors.length) return { ok: false, errors };

  // Only whitelisted own keys are visible to the template.
  const visible: Record<string, TemplateValue> = {};
  for (const k of allowed) if (Object.hasOwn(context, k)) visible[k] = context[k];

  const html = options.channel !== 'push';
  const renderErrors: TemplateError[] = [];
  const raw = renderNodes(nodes, visible, html ? escapeHtml : (s) => s, options, renderErrors);
  if (renderErrors.length) return { ok: false, errors: renderErrors };
  const visibleText = html ? raw.replace(/<[^>]*>/g, '') : raw;
  if (!visibleText.trim()) return { ok: false, errors: [{ code: 'template.render.empty', index: 0 }] };

  if (options.channel === 'telegram') {
    const cut = truncateRenderedHtml(raw, options.limit);
    return { ok: true, text: cut.text, truncated: cut.truncated };
  }
  if (options.channel === 'email') {
    if (utf8Length(raw) > options.limit) return { ok: false, errors: [{ code: 'template.render.too_large', index: 0 }] };
    return { ok: true, text: raw, truncated: false };
  }
  const cut = truncatePush(raw, options.limit);
  return { ok: true, text: cut.text, truncated: cut.truncated };
}
