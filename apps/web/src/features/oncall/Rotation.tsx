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
  /**
   * What is wrong with the current draft (already translated), or null. `blocking`: the screen is sure (it saw every override and
   * vacation the check needs) and Save is disabled; otherwise it is a warning, Save stays enabled and the server decides.
   */
  readonly problem: { readonly text: string; readonly blocking: boolean } | null;
  readonly busy: boolean;
  readonly onDraft: (members: readonly string[] | null) => void;
  /** Resolves true when the order was saved. */
  readonly onSave: (members: readonly string[]) => Promise<boolean>;
}

const sameOrder = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Keys of the chips: a person may stand in a rotation more than once (the API allows it: two shifts of one rotation), so the key is the
 * person and the number of the occurrence. Moving one chip never moves it past another chip of the same person in a way that matters
 * (the two are equal), so the keys stay with their chips.
 */
export function chipKeys(order: readonly string[]): string[] {
  const seen = new Map<string, number>();
  return order.map((id) => {
    const n = seen.get(id) ?? 0;
    seen.set(id, n + 1);
    return `${id}#${String(n)}`;
  });
}

/**
 * The order of a rotation. Drag and drop with the mouse; the same with two buttons per person (keyboard, touch, screen reader).
 * A new order is a draft until "Save order": nothing is sent by a stray drop.
 * The API has no version of the order (the last save wins): when the saved order changes under an unsaved draft (somebody else saved,
 * seen on a refresh), the draft is dropped and the screen says so, rather than quietly sending an order built on the old one.
 */
export function Rotation({ heading, members, nameOf, hint, canEdit, problem, busy, onDraft, onSave }: RotationProps) {
  const t = messages.useT();
  const listId = useId();
  const [draft, setDraft] = useState<readonly string[]>(members);
  const [drag, setDrag] = useState<number | null>(null);
  const [over, setOver] = useState<number | null>(null);
  const [announce, setAnnounce] = useState('');
  const [replaced, setReplaced] = useState(false);
  const heading_ = useRef<HTMLSpanElement>(null);
  const listRef = useRef<HTMLOListElement>(null);
  // after a move the pressed arrow may be disabled now (the person reached an end): focus goes to the other arrow of the same chip
  const [refocus, setRefocus] = useState<{ index: number; want: 'earlier' | 'later' } | null>(null);
  useEffect(() => {
    if (refocus === null) return;
    const chip = listRef.current?.children.item(refocus.index) ?? null;
    const pick = (w: string) => chip?.querySelector<HTMLButtonElement>(`[data-move="${w}"]`);
    const first = pick(refocus.want);
    const target = first && !first.disabled ? first : pick(refocus.want === 'earlier' ? 'later' : 'earlier');
    target?.focus();
    setRefocus(null);
  }, [refocus, draft]);

  // The saved order changed (our save, a refresh, somebody else's save): the draft starts again from it. Compared by content, so a
  // refetch with the same order keeps the draft. (State adjusted while rendering: the React pattern for "reset on a prop change".)
  const [base, setBase] = useState<readonly string[]>(members);
  if (!sameOrder(base, members)) {
    setReplaced(!sameOrder(draft, base) && !sameOrder(draft, members));
    setBase(members);
    setDraft(members);
  }

  const dirty = !sameOrder(draft, members);
  const change = (next: readonly string[], from: number, to: number): void => {
    setDraft(next);
    setReplaced(false);
    onDraft(sameOrder(next, members) ? null : next);
    const id = draft[from];
    if (id !== undefined) setAnnounce(t('moved', { name: nameOf(id), position: to + 1, total: next.length }));
  };
  const shift = (from: number, to: number, via?: 'earlier' | 'later'): void => {
    change(move(draft, from, to), from, to);
    if (via !== undefined) setRefocus({ index: to, want: via });
  };
  const reset = (): void => { setDraft(members); setReplaced(false); onDraft(null); setAnnounce(''); heading_.current?.focus(); };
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
    if (drag !== null && !busy) shift(drag, index);
    setDrag(null);
    setOver(null);
  };
  const keys = chipKeys(draft);

  return (
    <div className="oncall-rotation">
      <span className="oncall-rotation-title" tabIndex={-1} ref={heading_}>{heading}</span>
      <ol className="oncall-chips" aria-label={heading} id={listId} ref={listRef}>
        {draft.map((id, i) => {
          const name = nameOf(id);
          return (
            <li
              key={keys[i] ?? `${id}#${String(i)}`}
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
      {replaced && canEdit && <p role="alert" className="oncall-problem">{t('orderReplaced')}</p>}
      {dirty && canEdit && <span className="oncall-quiet">{t('rotationNow')}</span>}
      {problem !== null && dirty && <p role="alert" className="oncall-problem">{problem.text}</p>}
      {canEdit && dirty && (
        <div className="oncall-rotation-actions">
          <Button variant="ghost" onClick={reset} disabled={busy}>{t('resetOrder')}</Button>
          <Button variant="primary" onClick={() => { void save(); }} loading={busy} disabled={problem?.blocking === true}>{t('saveOrder')}</Button>
        </div>
      )}
    </div>
  );
}
