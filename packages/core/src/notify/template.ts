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

/** Telegram: Bot API limit of a message. Email and push: product limits, parameters of render. */
export const CHANNEL_LIMITS: Readonly<Record<TemplateChannel, number>> = { telegram: 4096, email: 200_000, push: 1024 };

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
const HREF = /^\s+href="(?:https?:\/\/|tg:\/\/)[^"\s<>]*"$/;
const ENTITY = /^&(?:amp|lt|gt|quot|#\d{1,7}|#x[0-9a-fA-F]{1,6});/;

function scanText(
  text: string,
  index: number,
  channel: 'telegram' | 'email',
  stack: string[],
  errors: TemplateError[],
): void {
  const tags = channel === 'telegram' ? TELEGRAM_TAGS : EMAIL_TAGS;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '&') {
      if (!ENTITY.test(text.slice(i, i + 12))) errors.push({ code: 'template.html.bad_entity', index: index + i });
    } else if (ch === '<') {
      const end = text.indexOf('>', i);
      const next = text.indexOf('<', i + 1);
      if (end === -1 || (next !== -1 && next < end)) {
        errors.push({ code: 'template.html.unterminated_tag', index: index + i });
        return;
      }
      const raw = text.slice(i, end + 1);
      i = end;
      const closing = /^<\/([a-z][a-z0-9-]*)>$/.exec(raw);
      if (closing) {
        const name = closing[1] ?? '';
        if (!tags.has(name) || VOID_TAGS.has(name)) errors.push({ code: 'template.html.tag_not_allowed', index: index + i, name });
        else if (stack.pop() !== name) errors.push({ code: 'template.html.unbalanced', index: index + i, name });
        continue;
      }
      const opening = /^<([a-z][a-z0-9-]*)(\s[^<>]*?)?(\/)?>$/.exec(raw);
      const name = opening?.[1] ?? '';
      const attrs = opening?.[2] ?? '';
      if (!opening || !tags.has(name)) {
        errors.push({ code: 'template.html.tag_not_allowed', index: index + i, name: name || raw });
        continue;
      }
      const attrsOk =
        name === 'a' ? HREF.test(attrs) : name === 'span' && channel === 'telegram' ? attrs === ' class="tg-spoiler"' : attrs === '';
      if (!attrsOk) {
        errors.push({ code: 'template.html.tag_not_allowed', index: index + i, name });
        continue;
      }
      if (!VOID_TAGS.has(name) && !opening[3]) stack.push(name);
    }
  }
}

function scanHtml(nodes: readonly Node[], channel: 'telegram' | 'email', errors: TemplateError[]): void {
  const stack: string[] = [];
  let lastIndex = 0;
  for (const n of nodes) {
    lastIndex = n.index;
    if (n.t === 'text') scanText(n.text, n.index, channel, stack, errors);
    else if (n.t === 'section') scanHtml(n.children, channel, errors);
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
  if (options.channel !== 'push') scanHtml(nodes, options.channel, errors);
  return errors;
}

// ---- rendering ----

export interface RenderOptions extends ValidateOptions {
  /** Zone of the `time`, `date` and `datetime` filters (the zone of the company or the recipient). */
  readonly timeZone: string;
  /** Overrides CHANNEL_LIMITS[channel]. */
  readonly maxLength?: number;
}

export type RenderResult =
  | { readonly ok: true; readonly text: string; readonly truncated: boolean }
  | { readonly ok: false; readonly errors: readonly TemplateError[] };

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&#39;'));
}

const pad = (n: number): string => String(n).padStart(2, '0');

function applyFilter(name: string, value: TemplateValue, timeZone: string): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  // Intl is the only source of zone rules
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(value);
  const get = (t: string): string => parts.find((p) => p.type === t)?.value ?? '';
  const date = `${get('year')}-${pad(Number(get('month')))}-${pad(Number(get('day')))}`;
  const time = `${pad(Number(get('hour')) % 24)}:${pad(Number(get('minute')))}`;
  return name === 'time' ? time : name === 'date' ? date : `${date} ${time}`;
}

function truthy(v: TemplateValue): boolean {
  return v !== undefined && v !== null && v !== false && v !== '';
}

function renderNodes(
  nodes: readonly Node[],
  ctx: TemplateContext,
  escape: (s: string) => string,
  timeZone: string,
  errors: TemplateError[],
): string {
  let out = '';
  for (const n of nodes) {
    if (n.t === 'text') out += n.text;
    else if (n.t === 'section') {
      if (Object.hasOwn(ctx, n.path) && truthy(ctx[n.path])) out += renderNodes(n.children, ctx, escape, timeZone, errors);
    } else {
      const raw = Object.hasOwn(ctx, n.path) ? ctx[n.path] : undefined;
      let text: string | null = raw === undefined || raw === null ? '' : String(raw);
      if (raw !== undefined && raw !== null) {
        for (const f of n.filters) {
          text = applyFilter(f, raw, timeZone);
          if (text === null) {
            errors.push({ code: 'template.render.filter_input', index: n.index, name: f });
            text = '';
            break;
          }
        }
      }
      out += escape(text ?? '');
    }
  }
  return out;
}

const HTML_TOKEN = /<\/?[a-z][^>]*>|&(?:[a-zA-Z]+|#\d+|#x[0-9a-fA-F]+);|[\s\S]/gu;

/**
 * Truncates rendered HTML to `limit` visible characters (UTF-16 units, tags count 0, an entity counts 1)
 * without cutting a tag, an entity or a surrogate pair; open tags are closed and an ellipsis is added.
 */
export function truncateHtml(html: string, limit: number): { text: string; truncated: boolean } {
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
    if (tag && t.length > 1 && t.startsWith('<')) {
      const name = tag[2] ?? '';
      if (tag[1]) open.pop();
      else if (!VOID_TAGS.has(name) && !t.endsWith('/>')) open.push(name);
    }
  }
  out += '…';
  while (open.length) out += `</${open.pop() ?? ''}>`;
  return { text: out, truncated: true };
}

function truncatePlain(text: string, limit: number): { text: string; truncated: boolean } {
  const chars = Array.from(text);
  if (chars.length <= limit) return { text, truncated: false };
  return { text: `${chars.slice(0, Math.max(0, limit - 1)).join('')}…`, truncated: true };
}

/** Validates and renders. Unknown variables and broken markup are errors, never silently printed. */
export function renderTemplate(source: string, context: TemplateContext, options: RenderOptions): RenderResult {
  const allowed = new Set(options.variables ?? N5_VARIABLES);
  const { nodes, errors } = parse(source, allowed);
  if (options.channel !== 'push') scanHtml(nodes, options.channel, errors);
  if (!isValidZone(options.timeZone)) errors.push({ code: 'template.render.bad_time_zone', index: 0, name: options.timeZone });
  if (errors.length) return { ok: false, errors };

  // Only whitelisted keys are visible to the template.
  const visible: Record<string, TemplateValue> = {};
  for (const k of allowed) if (Object.hasOwn(context, k)) visible[k] = context[k];

  const html = options.channel !== 'push';
  const renderErrors: TemplateError[] = [];
  const raw = renderNodes(nodes, visible, html ? escapeHtml : (s) => s, options.timeZone, renderErrors);
  if (renderErrors.length) return { ok: false, errors: renderErrors };
  const limit = options.maxLength ?? CHANNEL_LIMITS[options.channel];
  const cut = html ? truncateHtml(raw, limit) : truncatePlain(raw, limit);
  return { ok: true, text: cut.text, truncated: cut.truncated };
}

function isValidZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone });
    return true;
  } catch {
    return false;
  }
}
