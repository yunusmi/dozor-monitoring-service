import { Button } from '@dozor/ui/button';
import { ArrowLeft } from '@phosphor-icons/react/dist/ssr/ArrowLeft';
import { ArrowRight } from '@phosphor-icons/react/dist/ssr/ArrowRight';
import { DotsSixVertical } from '@phosphor-icons/react/dist/ssr/DotsSixVertical';
import { useEffect, useId, useState, type DragEvent } from 'react';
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
  readonly onSave: (members: readonly string[]) => void;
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

  // the server's order changed (a save, a refresh): the draft starts again from it
  useEffect(() => { setDraft(members); }, [members]);

  const dirty = !sameOrder(draft, members);
  const change = (next: readonly string[], from: number, to: number): void => {
    setDraft(next);
    onDraft(sameOrder(next, members) ? null : next);
    const id = draft[from];
    if (id !== undefined) setAnnounce(t('moved', { name: nameOf(id), position: to + 1, total: next.length }));
  };
  const shift = (from: number, to: number): void => { change(move(draft, from, to), from, to); };
  const reset = (): void => { setDraft(members); onDraft(null); setAnnounce(''); };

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
      <span className="oncall-rotation-title">{heading}</span>
      <ol className="oncall-chips" aria-label={heading} id={listId}>
        {draft.map((id, i) => {
          const name = nameOf(id);
          return (
            <li
              key={id}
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
                  <Button variant="ghost" className="oncall-chip-btn" icon={<ArrowLeft size={14} aria-hidden="true" />} aria-label={t('moveEarlier', { name })} disabled={busy || i === 0} onClick={() => { shift(i, i - 1); }} />
                  <Button variant="ghost" className="oncall-chip-btn" icon={<ArrowRight size={14} aria-hidden="true" />} aria-label={t('moveLater', { name })} disabled={busy || i === draft.length - 1} onClick={() => { shift(i, i + 1); }} />
                  <span className="oncall-grip" aria-hidden="true" title={t('dragHandle', { name })}><DotsSixVertical size={16} /></span>
                </span>
              ) : null}
            </li>
          );
        })}
      </ol>
      <span className="oncall-quiet">{hint}</span>
      <p role="status" className="dz-sr-only">{announce}</p>
      {problem !== null && dirty && <p role="alert" className="oncall-problem">{problem}</p>}
      {canEdit && dirty && (
        <div className="oncall-rotation-actions">
          <Button variant="ghost" onClick={reset} disabled={busy}>{t('resetOrder')}</Button>
          <Button variant="primary" onClick={() => { onSave(draft); }} loading={busy} disabled={problem !== null}>{t('saveOrder')}</Button>
        </div>
      )}
    </div>
  );
}
