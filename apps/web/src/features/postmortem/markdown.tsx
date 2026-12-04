import { isStrictHttpUrl } from '@dozor/contracts/common';
import type { ReactNode } from 'react';
import type { IncidentContext, PostmortemRecord, SectionKey } from './source';
import { SECTION_KEYS } from './source';

/**
 * A tiny, SAFE renderer for the text of a postmortem. It builds React elements only (never an HTML string), so markup typed by a person is
 * shown as plain text. Supported: paragraphs, "- " / "* " lists, "## " headings (shown one level below the page's), **bold**, `code`, and
 * [text](http(s) url). Any other link scheme (javascript:, data:, ...) stays plain text. Control and invisible characters are dropped.
 */
type Block = { kind: 'p' | 'h'; text: string } | { kind: 'ul'; items: string[] };

/** Control, invisible and bidi-spoofing characters (ZWNJ and ZWJ stay: scripts need them). Written as escapes on purpose. */
const HIDDEN = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B\u200E\u200F\u2028\u2029\u202A-\u202E\u2060-\u206F\uFEFF\uFFF9-\uFFFB\u{E0000}-\u{E007F}]/gu;

/** A UTF-16 surrogate without its pair (a cut emoji): it cannot be stored as UTF-8 and is shown as a broken box. Written as escapes. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

export function clean(value: string): string {
  return value.replace(HIDDEN, '').replace(LONE_SURROGATE, '\uFFFD');
}

const blockCache = new Map<string, Block[]>();

/**
 * app/public offers no "session reset / company switch" hook, so the page clears the cache itself when it unmounts or the company
 * changes (see PostmortemView): text of one company is not kept in memory after the person has left it.
 */
export function clearBlockCache(): void {
  blockCache.clear();
}

/** The number of memoised texts (tests). */
export function blockCacheSize(): number {
  return blockCache.size;
}

/** Memoised (a section is re-rendered on every keystroke elsewhere); the cache is small and keyed by the text. */
export function parseBlocks(source: string): Block[] {
  const hit = blockCache.get(source);
  if (hit !== undefined) return hit;
  const blocks = parseBlocksUncached(source);
  if (blockCache.size >= 50) blockCache.clear();
  blockCache.set(source, blocks);
  return blocks;
}

function parseBlocksUncached(source: string): Block[] {
  const blocks: Block[] = [];
  let para: string[] = [];
  let items: string[] | null = null;
  const flushPara = (): void => { if (para.length > 0) blocks.push({ kind: 'p', text: para.join('\n') }); para = []; };
  const flushList = (): void => { if (items !== null) blocks.push({ kind: 'ul', items }); items = null; };
  for (const raw of clean(source).replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trimEnd();
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    if (line.trim() === '') { flushPara(); flushList(); continue; }
    if (bullet?.[1] !== undefined) { flushPara(); (items ??= []).push(bullet[1]); continue; }
    if (heading?.[1] !== undefined) { flushPara(); flushList(); blocks.push({ kind: 'h', text: heading[1] }); continue; }
    flushList();
    para.push(line);
  }
  flushPara();
  flushList();
  return blocks;
}

export function safeHref(value: string): string | null {
  const raw = value.trim();
  if (raw !== value || !isStrictHttpUrl(raw)) return null;
  try {
    const url = new URL(raw);
    return (url.protocol === 'https:' || url.protocol === 'http:') && url.username === '' && url.password === '' ? url.href : null;
  } catch {
    return null;
  }
}

const INLINE = /(\*\*[^*\n]{1,500}\*\*|`[^`\n]{1,500}`|\[[^\]\n]{1,500}\]\([^)\s]{1,2048}\))/;
const LINK = /^\[([^\]\n]{1,500})\]\(([^)\s]{1,2048})\)$/;

export function renderInline(text: string): ReactNode[] {
  return text.split(INLINE).map((part, i) => {
    if (part === '') return null;
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) return <strong key={i}>{part.slice(2, -2)}</strong>;
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) return <code key={i}>{part.slice(1, -1)}</code>;
    const link = LINK.exec(part);
    if (link?.[1] !== undefined && link[2] !== undefined) {
      const href = safeHref(link[2]);
      return href === null ? part : <a key={i} href={href} target="_blank" rel="noopener noreferrer nofollow">{link[1]}</a>;
    }
    return part;
  });
}

export function Prose({ text }: { text: string }) {
  return (
    <div className="pm-prose">
      {parseBlocks(text).map((b, i) => {
        if (b.kind === 'ul') return <ul key={i}>{b.items.map((item, j) => <li key={j}>{renderInline(item)}</li>)}</ul>;
        if (b.kind === 'h') return <p key={i} className="pm-prose-h">{renderInline(b.text)}</p>;
        return <p key={i}>{renderInline(b.text)}</p>;
      })}
    </div>
  );
}

export interface ExportLabels {
  readonly title: string;
  readonly status: string;
  readonly sections: Readonly<Record<SectionKey, string>>;
  readonly tasks: string;
  readonly noOwner: string;
  readonly ownerName: (id: string | null) => string;
}

/** Markdown of the whole postmortem for Notion and Confluence (copy or file). The person's own text goes in as written (control characters dropped). */
export function toMarkdown(context: IncidentContext, record: PostmortemRecord, labels: ExportLabels): string {
  const lines = [`# INC-${String(context.number)} · ${clean(context.title).replace(/\n/g, ' ')}`, '', `${labels.status}: ${labels.title}`, ''];
  for (const key of SECTION_KEYS) {
    const text = clean(record.sections[key]).trim();
    if (text === '') continue;
    lines.push(`## ${labels.sections[key]}`, '', text, '');
  }
  if (record.tasks.length > 0) {
    lines.push(`## ${labels.tasks}`, '');
    for (const t of record.tasks) lines.push(`- [${t.done ? 'x' : ' '}] ${clean(t.title).replace(/\n/g, ' ')} — ${labels.ownerName(t.ownerId)}`);
    lines.push('');
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

/** A file name safe on every system: INC-143-postmortem.md. */
export const exportFileName = (number: number): string => `INC-${String(Math.trunc(number))}-postmortem.md`;
