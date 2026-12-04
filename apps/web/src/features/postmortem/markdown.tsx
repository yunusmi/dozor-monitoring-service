import type { ReactNode } from 'react';
import type { IncidentContext, PostmortemRecord, SectionKey } from './source';
import { SECTION_KEYS } from './source';

/**
 * A tiny, SAFE renderer for the text of a postmortem. It builds React elements only (never an HTML string), so markup typed by a person is
 * shown as plain text. Supported: paragraphs, "- " / "* " lists, "## " headings (shown one level below the page's), **bold**, `code`, and
 * [text](http(s) url). Any other link scheme (javascript:, data:, ...) stays plain text. Control and invisible characters are dropped.
 */
type Block = { kind: 'p' | 'h'; text: string } | { kind: 'ul'; items: string[] };

export function clean(value: string): string {
  let out = '';
  for (const ch of value) {
    const cp = ch.codePointAt(0) ?? 0;
    const bad = (cp <= 0x1f && cp !== 0x0a && cp !== 0x09) || (cp >= 0x7f && cp <= 0x9f) || (cp >= 0x200b && cp <= 0x200f) || cp === 0x2028 || cp === 0x2029 || (cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2060 && cp <= 0x206f) || cp === 0xfeff;
    if (!bad) out += ch;
  }
  return out;
}

export function parseBlocks(source: string): Block[] {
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
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}

const INLINE = /(\*\*[^*\n]+\*\*|`[^`\n]+`|\[[^\]\n]+\]\([^)\s]+\))/;

export function renderInline(text: string): ReactNode[] {
  return text.split(INLINE).map((part, i) => {
    if (part === '') return null;
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) return <strong key={i}>{part.slice(2, -2)}</strong>;
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) return <code key={i}>{part.slice(1, -1)}</code>;
    const link = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(part);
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
