import { Button } from '@dozor/ui/button';
import { ArrowLeft } from '@phosphor-icons/react/dist/ssr/ArrowLeft';
import { ArrowRight } from '@phosphor-icons/react/dist/ssr/ArrowRight';
import { DotsSixVertical } from '@phosphor-icons/react/dist/ssr/DotsSixVertical';
import { useEffect, useId, useRef, useState, type DragEvent } from 'react';
import { messages } from './messages';
import { initials, move } from './model';

export interface RotationProps {
  readonly heading: string;
  readonly members: readonly string[];
  readonly nameOf: (id: string) => string;
  readonly hint: string;
  readonly canEdit: boolean;
  /** Why the current draft cannot be saved (already translated), or null. */
  readonly problem: string | null;
  readonly busy: boolean;
  readonly onDraft: (members: readonly string[] | null) => void;
  /** Resolves true when the order was saved. */
  readonly onSave: (members: readonly string[]) => Promise<boolean>;
}

const sameOrder = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * The order of a rotation. Drag and drop with the mouse; the same with two buttons per person (keyboard, touch, screen reader).
 * A new order is a draft until "Save order": nothing is sent by a stray drop.
 */
export function Rotation({ heading, members, nameOf, hint, canEdit, problem, busy, onDraft, onSave }: RotationProps) {
  const t = messages.useT();
  const listId = useId();
  const [draft, setDraft] = useState<readonly string[]>(members);
  const [drag, setDrag] = useState<number | null>(null);
  const [over, setOver] = useState<number | null>(null);
  const [announce, setAnnounce] = useState('');
  const heading_ = useRef<HTMLSpanElement>(null);
  const listRef = useRef<HTMLOListElement>(null);
  // after a move the pressed arrow may be disabled now (the person reached an end): focus goes to the other arrow of the same chip
  const [refocus, setRefocus] = useState<{ id: string; want: 'earlier' | 'later' } | null>(null);
  useEffect(() => {
    if (refocus === null) return;
    const chip = [...(listRef.current?.querySelectorAll<HTMLElement>('[data-member]') ?? [])].find((c) => c.dataset['member'] === refocus.id);
    const pick = (w: string) => chip?.querySelector<HTMLButtonElement>(`[data-move="${w}"]`);
    const first = pick(refocus.want);
    const target = first && !first.disabled ? first : pick(refocus.want === 'earlier' ? 'later' : 'earlier');
    target?.focus();
    setRefocus(null);
  }, [refocus, draft]);

  // the server's order changed (a save, a refresh): the draft starts again from it
  useEffect(() => { setDraft(members); }, [members]);

  const dirty = !sameOrder(draft, members);
  const change = (next: readonly string[], from: number, to: number): void => {
    setDraft(next);
    onDraft(sameOrder(next, members) ? null : next);
    const id = draft[from];
    if (id !== undefined) setAnnounce(t('moved', { name: nameOf(id), position: to + 1, total: next.length }));
  };
  const shift = (from: number, to: number, via?: 'earlier' | 'later'): void => {
    change(move(draft, from, to), from, to);
    const id = draft[from];
    if (via !== undefined && id !== undefined) setRefocus({ id, want: via });
  };
  const reset = (): void => { setDraft(members); onDraft(null); setAnnounce(''); heading_.current?.focus(); };
  const save = async (): Promise<void> => {
    if (await onSave(draft)) heading_.current?.focus();
  };

  const dragStart = (index: number) => (e: DragEvent): void => {
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', String(index));
    setDrag(index);
  };
  const drop = (index: number) => (e: DragEvent): void => {
    e.preventDefault();
    if (drag !== null) shift(drag, index);
    setDrag(null);
    setOver(null);
  };

  return (
    <div className="oncall-rotation">
      <span className="oncall-rotation-title" tabIndex={-1} ref={heading_}>{heading}</span>
      <ol className="oncall-chips" aria-label={heading} id={listId} ref={listRef}>
        {draft.map((id, i) => {
          const name = nameOf(id);
          return (
            <li
              key={id}
              data-member={id}
              className={`oncall-chip${drag === i ? ' is-drag' : ''}${over === i && drag !== i ? ' is-over' : ''}`}
              draggable={canEdit && !busy}
              onDragStart={canEdit ? dragStart(i) : undefined}
              onDragOver={canEdit ? (e) => { e.preventDefault(); setOver(i); } : undefined}
              onDragLeave={canEdit ? () => { setOver(null); } : undefined}
              onDrop={canEdit ? drop(i) : undefined}
              onDragEnd={() => { setDrag(null); setOver(null); }}
            >
              <span className="oncall-avatar" aria-hidden="true">{initials(name)}</span>
              <span className="oncall-chip-name">{name}</span>
              {canEdit ? (
                <span className="oncall-chip-tools">
                  <Button variant="ghost" className="oncall-chip-btn" data-move="earlier" icon={<ArrowLeft size={14} aria-hidden="true" />} aria-label={t('moveEarlier', { name })} disabled={busy || i === 0} onClick={() => { shift(i, i - 1, 'earlier'); }} />
                  <Button variant="ghost" className="oncall-chip-btn" data-move="later" icon={<ArrowRight size={14} aria-hidden="true" />} aria-label={t('moveLater', { name })} disabled={busy || i === draft.length - 1} onClick={() => { shift(i, i + 1, 'later'); }} />
                  <span className="oncall-grip" aria-hidden="true" title={t('dragHandle', { name })}><DotsSixVertical size={16} /></span>
                </span>
              ) : null}
            </li>
          );
        })}
      </ol>
      <span className="oncall-quiet">{hint}</span>
      <p role="status" className="dz-sr-only">{announce}</p>
      {dirty && canEdit && <span className="oncall-quiet">{t('rotationNow')}</span>}
      {problem !== null && dirty && <p role="alert" className="oncall-problem">{problem}</p>}
      {canEdit && dirty && (
        <div className="oncall-rotation-actions">
          <Button variant="ghost" onClick={reset} disabled={busy}>{t('resetOrder')}</Button>
          <Button variant="primary" onClick={() => { void save(); }} loading={busy} disabled={problem !== null}>{t('saveOrder')}</Button>
        </div>
      )}
    </div>
  );
}
