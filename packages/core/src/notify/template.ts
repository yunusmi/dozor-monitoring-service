import { capCodePoints, firstUnsafe, isBlank, stripLeadingBlank, stripUnsafe } from './sanitize.ts';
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
/** Telegram does not accept longer messages (UTF-16 units after the entities are decoded). */
export const TELEGRAM_MAX_LENGTH = 4096;
/** Smallest limit: less would not hold one character (as an entity) and the ellipsis in every channel. */
export const MIN_RENDER_LIMIT = 16;
/** Rendering stops at this size (UTF-16 units of the body, markup included), whatever the limits say. */
export const MAX_RENDERED_LENGTH = 500_000;
/** Of one value min(this, maxValueLength * VALUE_SOURCE_FACTOR) UTF-16 units are read. */
export const MAX_VALUE_SOURCE_LENGTH = 50_000;
/** Two units per code point, and as much again for characters that are removed. */
export const VALUE_SOURCE_FACTOR = 4;
const MAX_DEPTH = 5;

export type TemplateErrorCode =
  | 'template.not_text'
  | 'template.too_long'
  | 'template.unsafe_character'
  | 'template.empty'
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
  | 'template.render.telegram_limit'
  | 'template.render.filter_input'
  | 'template.render.value_cut';

export interface TemplateError {
  readonly code: TemplateErrorCode;
  /** Offset in the template source (0 when there is no place to point at). */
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

/** The characters that are rejected in literal text are rejected as entities, too. */
function codePointOk(cp: number): boolean {
  return cp <= 0x10ffff && firstUnsafe(String.fromCodePoint(cp)) === -1;
}

/** Length of a valid entity at the start of the text, 0 when it is not one (or names a code point that does not exist). */
function entityLength(text: string): number {
  const m = ENTITY.exec(text.slice(0, 12));
  if (!m) return 0;
  if (m[2] !== undefined && !codePointOk(Number(m[2]))) return 0;
  if (m[3] !== undefined && !codePointOk(parseInt(m[3], 16))) return 0;
  return m[0].length;
}

const NAMED_ENTITIES: ReadonlyMap<string, string> = new Map([['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"']]);

/** The text of a whole entity token; null for one that is not known. */
function decodeEntity(entity: string): string | null {
  const name = entity.slice(1, -1);
  const named = NAMED_ENTITIES.get(name);
  if (named !== undefined) return named;
  const cp = /^#\d{1,7}$/.test(name) ? Number(name.slice(1)) : /^#[xX][0-9a-fA-F]{1,6}$/.test(name) ? parseInt(name.slice(2), 16) : -1;
  return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : null;
}

function hrefOk(attrs: string): boolean {
  if (!HREF.test(attrs)) return false;
  // every & in the address must start a valid entity, and none of them may stand for a space
  for (let i = attrs.indexOf('&'); i !== -1; i = attrs.indexOf('&', i + 1)) {
    const length = entityLength(attrs.slice(i));
    if (!length || isBlank(decodeEntity(attrs.slice(i, i + length)) ?? '')) return false;
  }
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

function hasVariable(nodes: readonly Node[]): boolean {
  return nodes.some((n) => n.t === 'var' || (n.t === 'section' && hasVariable(n.children)));
}

function literalText(nodes: readonly Node[]): string {
  return nodes.map((n) => (n.t === 'text' ? n.text : n.t === 'section' ? literalText(n.children) : '')).join('');
}

function checkSource(source: string, options: ValidateOptions): ParseResult {
  if (typeof source !== 'string') return { nodes: [], errors: [{ code: 'template.not_text', index: 0 }] };
  const { nodes, errors } = parse(source, new Set(options.variables ?? N5_VARIABLES));
  if (options.channel !== 'push') scanHtml(nodes, options.channel, false, errors);
  return { nodes, errors };
}

/** Check before saving a template (strict). An empty list means the template is safe to store and render. */
export function validateTemplate(source: string, options: ValidateOptions): TemplateError[] {
  const { nodes, errors } = checkSource(source, options);
  if (errors.some((e) => e.code === 'template.not_text' || e.code === 'template.too_long')) return errors;
  const unsafe = firstUnsafe(source);
  if (unsafe !== -1) errors.push({ code: 'template.unsafe_character', index: unsafe });
  // a template that can only give an empty message
  if (!errors.length && !hasVariable(nodes) && isBlank(visibleText(literalText(nodes), options.channel))) {
    errors.push({ code: 'template.empty', index: 0 });
  }
  return errors;
}

// ---- rendering ----

export interface RenderOptions extends ValidateOptions {
  /** Zone of the `time`, `date` and `datetime` filters (the zone of the company or the recipient). */
  readonly timeZone: string;
  /**
   * Size limit, required (the product has not fixed the numbers for email and push):
   * telegram: visible characters (UTF-16 units, tags not counted), the text is cut; never above TELEGRAM_MAX_LENGTH;
   * email: UTF-8 bytes of the rendered body, a larger body is replaced by a short one: its text without markup, cut;
   * push: UTF-8 bytes of the text as escaped in the JSON payload, the text is cut.
   * At least MIN_RENDER_LIMIT.
   */
  readonly limit: number;
  /**
   * Longest value of one variable in code points; longer values are cut with an ellipsis and reported as `template.render.value_cut`.
   * The read cap wins: of one value never more than MAX_VALUE_SOURCE_LENGTH (50,000) UTF-16 units are read, so a larger
   * maxValueLength does not give a longer value.
   */
  readonly maxValueLength: number;
}

export type RenderResult =
  /** problems: what was wrong but did not stop the message. */
  | { readonly ok: true; readonly text: string; readonly truncated: boolean; readonly problems: readonly TemplateError[] }
  /** Nothing can be sent from this template: the caller sends its built-in text and reports the errors. */
  | { readonly ok: false; readonly errors: readonly TemplateError[] };

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&#39;'));
}

const pad = (n: number): string => String(n).padStart(2, '0');

/** null: the value is not a time. Without a usable zone the time is given in UTC and says so. */
function applyFilter(name: string, value: TemplateValue, timeZone: string | null): string | null {
  if (typeof value !== 'number' || !isValidInstant(value)) return null;
  const p = localParts(value, timeZone ?? 'UTC');
  const date = `${p.year}-${pad(p.month)}-${pad(p.day)}`;
  const time = `${pad(p.hour)}:${pad(p.minute)}`;
  return `${name === 'time' ? time : name === 'date' ? date : `${date} ${time}`}${timeZone === null ? ' UTC' : ''}`;
}

function truthy(v: TemplateValue): boolean {
  return v !== undefined && v !== null && v !== false && v !== '';
}

/** Work done on values in one render, in UTF-16 units: the tests prove with it that a value is prepared once. */
export interface RenderWork {
  sanitized: number;
  escaped: number;
}

interface ValueText {
  readonly text: string;
  readonly cut: boolean;
}

function valueText(raw: TemplateValue, maxValueLength: number, work: RenderWork): ValueText {
  if (typeof raw === 'string') {
    const read = raw.slice(0, Math.min(MAX_VALUE_SOURCE_LENGTH, maxValueLength * VALUE_SOURCE_FACTOR));
    work.sanitized += read.length;
    // invisible leading characters go before the cap: they must not use up the room of the visible text
    const clean = stripLeadingBlank(stripUnsafe(read, true));
    const unread = raw.length > read.length;
    const text = capCodePoints(unread ? `${clean}…` : clean, maxValueLength);
    return { text, cut: unread || text !== clean };
  }
  if (typeof raw === 'number' || typeof raw === 'boolean') return { text: String(raw), cut: false };
  return { text: '', cut: false };
}

interface PreparedValue {
  readonly text: string;
  readonly escaped: string;
}

interface RenderState {
  readonly escape: (s: string) => string;
  readonly timeZone: string | null;
  readonly maxValueLength: number;
  readonly problems: TemplateError[];
  readonly work: RenderWork;
  /** Values by path, so that a variable costs its size once however often the template repeats it. */
  readonly prepared: Map<string, PreparedValue>;
  /** Variables already reported (one problem per variable and kind, however often the template repeats it). */
  readonly reported: Set<string>;
  out: string;
  /** The size bound was reached: the rest of the template was not rendered. */
  full: boolean;
}

/** One code point becomes at most this many UTF-16 units after escaping (&quot;). */
const MAX_ESCAPED = 6;

function prepare(text: string, s: RenderState): PreparedValue {
  s.work.escaped += text.length;
  return { text, escaped: s.escape(text) };
}

function report(s: RenderState, code: 'template.render.filter_input' | 'template.render.value_cut', n: { path: string; index: number }, name: string): void {
  const key = `${code}:${n.path}`;
  if (s.reported.has(key)) return;
  s.reported.add(key);
  s.problems.push({ code, index: n.index, name });
}

function renderNodes(nodes: readonly Node[], ctx: TemplateContext, s: RenderState): void {
  for (const n of nodes) {
    if (s.full) return;
    const room = MAX_RENDERED_LENGTH - s.out.length;
    if (n.t === 'text') {
      // a literal is never cut in the middle: it may hold tags
      if (n.text.length <= room) s.out += n.text;
      else s.full = true;
    } else if (n.t === 'section') {
      if (Object.hasOwn(ctx, n.path) && truthy(ctx[n.path])) renderNodes(n.children, ctx, s);
    } else {
      const raw = Object.hasOwn(ctx, n.path) ? ctx[n.path] : undefined;
      let value = s.prepared.get(n.path);
      if (!value) {
        const v = valueText(raw, s.maxValueLength, s.work);
        value = prepare(v.text, s);
        s.prepared.set(n.path, value);
        if (v.cut) report(s, 'template.render.value_cut', n, n.path);
      }
      const filter = n.filters[0];
      let filtered = false;
      if (filter !== undefined && raw !== undefined && raw !== null) {
        const f = applyFilter(filter, raw, s.timeZone);
        if (f === null) report(s, 'template.render.filter_input', n, filter);
        if (f !== null) {
          value = prepare(f, s);
          filtered = true;
        }
      }
      if (value.escaped.length > room) {
        s.full = true;
        // the output of a filter is not the raw value: nothing of the value was cut (the render is truncated, and email also reports too_large)
        if (!filtered) report(s, 'template.render.value_cut', n, n.path);
        value = prepare(capCodePoints(value.text, Math.floor(room / MAX_ESCAPED)), s);
      }
      s.out += value.escaped;
    }
  }
}

// ---- cutting ----

/** Work done by the scanner, in characters looked at: the tests prove with it that the work is linear. */
export interface ScanCounter {
  steps: number;
}

const TAG = /^<(\/)?([a-z][a-z0-9-]*)(?:\s[^<>]*)?\/?>$/;
const MAX_ENTITY = 10; // "&#1114111;", "&#x10FFFF;"

/** End of the token that starts at `pos`: a tag, an entity, or one code point. */
function tokenEnd(html: string, pos: number, counter: ScanCounter): number {
  const ch = html[pos];
  counter.steps++;
  if (ch === '<' || ch === '&') {
    const stop = ch === '<' ? html.length : Math.min(html.length, pos + MAX_ENTITY);
    const close = ch === '<' ? '>' : ';';
    let i = pos + 1;
    while (i < stop && html[i] !== ch && html[i] !== close) i++;
    counter.steps += i - pos;
    const token = i < stop && html[i] === close ? html.slice(pos, i + 1) : '';
    if (ch === '<' ? TAG.test(token) : decodeEntity(token) !== null) return i + 1;
  }
  return pos + ((html.codePointAt(pos) ?? 0) > 0xffff ? 2 : 1);
}

interface Token {
  readonly raw: string;
  readonly isTag: boolean;
  /** What the reader sees: nothing for a tag, the character for an entity. */
  readonly text: string;
}

function* tokens(html: string, counter: ScanCounter): Generator<Token, void, undefined> {
  for (let pos = 0; pos < html.length; ) {
    const end = tokenEnd(html, pos, counter);
    const raw = html.slice(pos, end);
    pos = end;
    const isTag = raw.length > 1 && raw.startsWith('<');
    yield { raw, isTag, text: isTag ? '' : raw.length > 1 && raw.startsWith('&') ? (decodeEntity(raw) ?? raw) : raw };
  }
}

/** The text the reader sees: without tags, with decoded entities. */
function visibleText(rendered: string, channel: TemplateChannel): string {
  if (channel === 'push') return rendered;
  let out = '';
  for (const t of tokens(rendered, { steps: 0 })) out += t.text;
  return out;
}

/**
 * Keeps text tokens while they fit into `budget` minus the ellipsis. Invisible characters before the first visible one
 * are dropped: otherwise they could use up the budget and leave a message that looks empty.
 */
function cutter(budget: number, ellipsis: number, cost: (t: Token) => number): (t: Token) => 'keep' | 'drop' | 'stop' {
  let used = ellipsis;
  let started = false;
  return (t) => {
    if (!started && isBlank(t.text)) return 'drop';
    started = true;
    used += cost(t);
    return used > budget ? 'stop' : 'keep';
  };
}

/**
 * Truncates rendered HTML to `limit` visible characters as Telegram counts them (UTF-16 units after decoding the entities,
 * tags count 0) without cutting a tag, an entity or a surrogate pair; open tags are closed and an ellipsis is added.
 * Linear in the size of the text. The input is the output of the renderer (validated tags, escaped values).
 */
export function truncateRenderedHtml(html: string, limit: number, counter: ScanCounter = { steps: 0 }): { text: string; truncated: boolean } {
  let total = 0;
  for (const t of tokens(html, counter)) total += t.text.length;
  if (total <= limit) return { text: html, truncated: false };
  const take = cutter(limit, 1, (t) => t.text.length);
  const open: string[] = [];
  let out = '';
  for (const t of tokens(html, counter)) {
    if (t.isTag) {
      const tag = TAG.exec(t.raw);
      out += t.raw;
      if (tag?.[1]) open.pop();
      else if (!VOID_TAGS.has(tag?.[2] ?? '')) open.push(tag?.[2] ?? '');
      continue;
    }
    const step = take(t);
    if (step === 'stop') break;
    if (step === 'keep') out += t.raw;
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

function utf8Length(text: string): number {
  let n = 0;
  for (const c of text) n += utf8Cost(c.codePointAt(0) ?? 0);
  return n;
}

/** Cuts to `limit` bytes with the given cost of a token. */
function truncateBytes(source: Iterable<Token>, limit: number, cost: (t: Token) => number): string {
  const take = cutter(limit, utf8Cost(0x2026), cost);
  let out = '';
  for (const t of source) {
    const step = take(t);
    if (step === 'stop') break;
    if (step === 'keep') out += t.raw;
  }
  return `${out}…`;
}

const plain = (raw: string): Token => ({ raw, isTag: false, text: raw });

function* plainTokens(text: string): Generator<Token, void, undefined> {
  for (const c of text) yield plain(c);
}

const INLINE_TAG = /^<\/?(?:b|strong|i|em|u|s|code|a)[ >]/;

/** The text of an email body: without tags, a space in place of a tag that starts a new line. */
function* emailTokens(html: string): Generator<Token, void, undefined> {
  for (const t of tokens(html, { steps: 0 })) {
    if (!t.isTag) yield t;
    else if (!INLINE_TAG.test(t.raw)) yield plain(' ');
  }
}

/**
 * Validates and renders. An invalid template (unknown variables, broken markup) is an error, never silently printed.
 * Bad data in a valid template never stops the message: it is reported in `problems`.
 */
export function renderTemplate(
  source: string,
  context: TemplateContext,
  options: RenderOptions,
  work: RenderWork = { sanitized: 0, escaped: 0 },
): RenderResult {
  const problems: TemplateError[] = [];
  // a template stored before the check existed: removed before parsing, so nothing unchecked is assembled from the rest
  const unsafe = typeof source === 'string' && source.length <= MAX_TEMPLATE_SOURCE_LENGTH ? firstUnsafe(source) : -1;
  if (unsafe !== -1) problems.push({ code: 'template.unsafe_character', index: unsafe });
  const { nodes, errors } = checkSource(unsafe === -1 ? source : stripUnsafe(source, true), options);

  const zoneOk = isValidTimeZone(options.timeZone);
  if (!zoneOk) problems.push({ code: 'template.render.bad_time_zone', index: 0 });
  if (!Number.isInteger(options.limit) || options.limit < MIN_RENDER_LIMIT) errors.push({ code: 'template.render.bad_limit', index: 0 });
  if (!Number.isInteger(options.maxValueLength) || options.maxValueLength < 1) errors.push({ code: 'template.render.bad_limit', index: 0, name: 'maxValueLength' });
  if (errors.length) return { ok: false, errors };

  // Only whitelisted own keys are visible to the template.
  const visible: Record<string, TemplateValue> = {};
  for (const k of new Set(options.variables ?? N5_VARIABLES)) if (Object.hasOwn(context, k)) visible[k] = context[k];

  const html = options.channel !== 'push';
  const state: RenderState = {
    escape: html ? escapeHtml : (s) => s,
    timeZone: zoneOk ? options.timeZone : null,
    maxValueLength: options.maxValueLength,
    problems,
    work,
    prepared: new Map(),
    reported: new Set(),
    out: '',
    full: false,
  };
  renderNodes(nodes, visible, state);
  const raw = state.out;
  if (isBlank(visibleText(raw, options.channel))) return { ok: false, errors: [...problems, { code: 'template.render.empty', index: 0 }] };

  if (options.channel === 'telegram') {
    if (options.limit > TELEGRAM_MAX_LENGTH) problems.push({ code: 'template.render.telegram_limit', index: 0 });
    // a body that reached the size bound is far above the limit, so it is always cut and its open tags are closed
    return { ok: true, ...truncateRenderedHtml(raw, Math.min(options.limit, TELEGRAM_MAX_LENGTH)), problems };
  }
  const limit = Math.min(options.limit, MAX_RENDERED_LENGTH);
  if (options.channel === 'push') {
    let size = 0;
    for (const c of raw) size += jsonCost(c);
    if (size <= limit && !state.full) return { ok: true, text: raw, truncated: false, problems };
    return { ok: true, text: truncateBytes(plainTokens(raw), limit, (t) => jsonCost(t.text)), truncated: true, problems };
  }
  if (utf8Length(raw) <= limit && !state.full) return { ok: true, text: raw, truncated: false, problems };
  problems.push({ code: 'template.render.too_large', index: 0 });
  return { ok: true, text: truncateBytes(emailTokens(raw), limit, (t) => utf8Length(t.raw)), truncated: true, problems };
}
