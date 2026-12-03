// N5 preview. The renderer is the pure one of @dozor/core (notify/template.ts): this file only chooses the sample data and the limits.
// The result is a STRING that the screen shows as text (a React text node inside <pre>): no markup is ever written into the page by this feature.
import {
  MAX_TEMPLATE_SOURCE_LENGTH,
  N5_VARIABLES,
  TELEGRAM_MAX_LENGTH,
  renderTemplate,
  validateTemplate,
  type TemplateChannel,
  type TemplateContext,
  type TemplateError,
} from '@dozor/core/notify';
import { MAX_TEMPLATE_LENGTH } from './contract';

export { N5_VARIABLES, MAX_TEMPLATE_LENGTH };
export const TEMPLATE_CHANNELS: readonly TemplateChannel[] = ['telegram', 'email', 'push'];

/**
 * ASSUMPTION: the product has not fixed the limits of email and push (see RenderOptions in core). Email: 20 000 bytes of body; push:
 * 4096 bytes of the JSON payload (the APNs ceiling). Telegram: the limit of Telegram. One value of a variable is cut at 300 characters.
 */
export const PREVIEW_LIMIT: Readonly<Record<TemplateChannel, number>> = { telegram: TELEGRAM_MAX_LENGTH, email: 20_000, push: 4096 };
export const PREVIEW_MAX_VALUE = 300;

/** Sample data of the preview: invented, never real. Values are data: `check.error` carries markup on purpose, to show it is escaped. */
export const SAMPLE_CONTEXT: TemplateContext = {
  'env.name': 'production',
  'service.name': 'gateway',
  'check.title': '/push-api/health',
  'check.error': 'HTTP 503 <upstream timeout>',
  'incident.id': 'INC-1042',
  'incident.started_at': Date.UTC(2026, 11, 3, 0, 12), // epoch ms: the time filters take a number
  'incident.regions': '3',
  cause: 'FCM quota',
  'oncall.telegram': '@anya_k',
  'deploy.version': '1.4.2',
};

export type PreviewState =
  | { readonly kind: 'empty' }
  | { readonly kind: 'invalid'; readonly errors: readonly TemplateError[] }
  | { readonly kind: 'ok'; readonly text: string; readonly truncated: boolean; readonly problems: readonly TemplateError[] };

/** What the editor knows about a body before saving: the contract's size bound and core's strict check. */
export function checkBody(body: string, channel: TemplateChannel): readonly TemplateError[] {
  if (body.length > MAX_TEMPLATE_LENGTH) return [{ code: 'template.too_long', index: MAX_TEMPLATE_LENGTH }];
  return validateTemplate(body, { channel });
}

export function buildPreview(
  body: string,
  channel: TemplateChannel,
  timeZone: string,
  context: TemplateContext = SAMPLE_CONTEXT,
): PreviewState {
  if (body.trim() === '') return { kind: 'empty' };
  // a body over core's own source bound is never handed to the renderer
  if (body.length > MAX_TEMPLATE_SOURCE_LENGTH) return { kind: 'invalid', errors: [{ code: 'template.too_long', index: MAX_TEMPLATE_SOURCE_LENGTH }] };
  const result = renderTemplate(body, context, { channel, timeZone, limit: PREVIEW_LIMIT[channel], maxValueLength: PREVIEW_MAX_VALUE });
  return result.ok ? { kind: 'ok', text: result.text, truncated: result.truncated, problems: result.problems } : { kind: 'invalid', errors: result.errors };
}

/** Insert `{{name}}` at the caret (or replace the selection); the bound of the contract is kept by the caller's check. */
export function insertVariable(body: string, name: string, start: number, end: number): { body: string; caret: number } {
  const s = Math.max(0, Math.min(start, body.length));
  const e = Math.max(s, Math.min(end, body.length));
  const tag = `{{${name}}}`;
  return { body: body.slice(0, s) + tag + body.slice(e), caret: s + tag.length };
}

// ---- what the recipient sees ----
// The renderer answers markup (telegram, email): tags of core's whitelist and entities, values escaped. The screen turns that into
// React elements through a small tokenizer: only the tags below are ever created, no attribute is read (a link is a styled span, it
// goes nowhere), an entity is decoded to text and a tag it does not know stays text. Nothing is parsed as HTML by the browser.

export type PreviewTag = 'strong' | 'em' | 'u' | 's' | 'code' | 'pre' | 'blockquote' | 'p' | 'br' | 'ul' | 'ol' | 'li' | 'h1' | 'h2' | 'h3' | 'link' | 'spoiler';
export type PreviewNode = string | { readonly tag: PreviewTag; readonly children: PreviewNode[] };

const TAGS: Readonly<Record<string, PreviewTag>> = {
  b: 'strong', strong: 'strong', i: 'em', em: 'em', u: 'u', ins: 'u', s: 's', strike: 's', del: 's', code: 'code', pre: 'pre',
  blockquote: 'blockquote', p: 'p', br: 'br', ul: 'ul', ol: 'ol', li: 'li', h1: 'h1', h2: 'h2', h3: 'h3', a: 'link', 'tg-spoiler': 'spoiler', span: 'spoiler',
};
const MAX_DEPTH = 20;
const BLOCKS: ReadonlySet<PreviewTag> = new Set<PreviewTag>(['ul', 'ol', 'pre', 'blockquote', 'p', 'h1', 'h2', 'h3']);
const MAX_NODES = 5000;

const ENTITY = /^&(?:(amp|lt|gt|quot)|#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6}));/;
const NAMED: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"' };

function decodeAt(text: string, at: number): { value: string; length: number } | null {
  const m = ENTITY.exec(text.slice(at, at + 12));
  if (m === null) return null;
  if (m[1] !== undefined) return { value: NAMED[m[1]] ?? '', length: m[0].length };
  const cp = m[2] !== undefined ? Number(m[2]) : parseInt(m[3] ?? '', 16);
  return cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff) ? { value: String.fromCodePoint(cp), length: m[0].length } : null;
}

export function toPreviewNodes(markup: string): PreviewNode[] {
  const root: PreviewNode[] = [];
  const stack: { tag: string; children: PreviewNode[] }[] = [];
  let current = root;
  let text = '';
  let count = 0;
  const flush = (): void => {
    if (text !== '') { current.push(text); text = ''; count++; }
  };
  for (let i = 0; i < markup.length && count < MAX_NODES; i++) {
    const ch = markup[i];
    if (ch === '&') {
      const e = decodeAt(markup, i);
      if (e !== null) { text += e.value; i += e.length - 1; } else text += ch;
      continue;
    }
    if (ch === '<') {
      const end = markup.indexOf('>', i);
      const m = end === -1 ? null : /^<(\/)?([a-z][a-z0-9-]*)(?:\s[^<>]*)?\/?>$/.exec(markup.slice(i, end + 1));
      const tag = m === null ? undefined : TAGS[m[2] ?? ''];
      if (m !== null && tag !== undefined && end !== -1) {
        flush();
        if (m[1] !== undefined) {
          const top = stack[stack.length - 1];
          if (top !== undefined && top.tag === m[2]) { stack.pop(); current = stack[stack.length - 1]?.children ?? root; }
        } else if (tag === 'br') {
          current.push({ tag, children: [] });
          count++;
        } else if (stack.length < MAX_DEPTH) {
          // as HTML does: a block opens after a paragraph ends, so a list never sits inside a <p> (invalid nesting)
          if (BLOCKS.has(tag) && stack[stack.length - 1]?.tag === 'p') { stack.pop(); current = stack[stack.length - 1]?.children ?? root; }
          const node = { tag, children: [] as PreviewNode[] };
          current.push(node);
          count++;
          stack.push({ tag: m[2] ?? '', children: node.children });
          current = node.children;
        }
        i = end;
        continue;
      }
    }
    text += ch ?? '';
  }
  flush();
  return root;
}

/** The text of a result as plain characters (what a screen reader and the tests read). */
export function nodesText(nodes: readonly PreviewNode[]): string {
  return nodes.map((n) => (typeof n === 'string' ? n : n.tag === 'br' ? '\n' : nodesText(n.children))).join('');
}

/** 1-based line and column of an offset of the source (the editor is a textarea: people look for a line, not an offset). */
export function lineColumn(source: string, index: number): { line: number; column: number } {
  const upto = source.slice(0, Math.max(0, Math.min(index, source.length)));
  const line = upto.split('\n').length;
  return { line, column: upto.length - (upto.lastIndexOf('\n') + 1) + 1 };
}
