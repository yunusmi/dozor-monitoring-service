import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { ArrowLeft } from '@phosphor-icons/react/dist/ssr/ArrowLeft';
import { ArrowRight } from '@phosphor-icons/react/dist/ssr/ArrowRight';
import { DotsSixVertical } from '@phosphor-icons/react/dist/ssr/DotsSixVertical';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { X } from '@phosphor-icons/react/dist/ssr/X';
import { MAX_LAYER_MEMBERS } from './contract';
import { useEffect, useId, useRef, useState, type DragEvent } from 'react';
import { Avatar } from './Avatar';
import { AddMember } from './Members';
import { messages } from './messages';
import { initials, move } from './model';
import type { PersonRow } from './source';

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
  /** The members of the company; those not in the layer may be added (an editor only). */
  readonly people: readonly PersonRow[];
  /** The label of the add picker (already translated). */
  readonly addLabel: string;
  readonly onDraft: (members: readonly string[] | null) => void;
  /** Resolves true when the order was saved. `expected`: the saved order this draft was built on (the version of the PATCH). */
  readonly onSave: (members: readonly string[], expected: readonly string[]) => Promise<boolean>;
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
 * The order and the people of a rotation. Drag and drop with the mouse; the same with two buttons per person (keyboard, touch, screen
 * reader); a remove button per person and a picker to add one at the end (T-386). A change is a draft until "Save rotation": nothing is
 * sent by a stray drop. The whole list goes in one PATCH /schedules/{id}/layers/{kind}, with `members` (the order this draft started
 * from) as its version: a save built on an order somebody else replaced meanwhile is refused by the server (409 `conflict`, T-367).
 * When the saved order changes under an unsaved draft (somebody else saved, seen on a refresh or after that refusal), the draft is
 * dropped and the screen says so.
 */
export function Rotation({ heading, members, nameOf, hint, canEdit, problem, busy, people, addLabel, onDraft, onSave }: RotationProps) {
  const t = messages.useT();
  const listId = useId();
  const [draft, setDraft] = useState<readonly string[]>(members);
  const [drag, setDrag] = useState<number | null>(null);
  const [over, setOver] = useState<number | null>(null);
  const [announce, setAnnounce] = useState('');
  const [replaced, setReplaced] = useState(false);
  const heading_ = useRef<HTMLSpanElement>(null);
  const listRef = useRef<HTMLOListElement>(null);
  // after a move the pressed arrow may be disabled now (the person reached an end): focus goes to the other arrow of the same chip;
  // after a removal it goes to the remove button of the person now in that place (or the last one), never to the page
  const [refocus, setRefocus] = useState<{ index: number; want: 'earlier' | 'later' | 'remove' } | null>(null);
  useEffect(() => {
    if (refocus === null) return;
    const items = listRef.current?.children;
    const chip = items?.item(Math.min(refocus.index, items.length - 1)) ?? null;
    const pick = (w: string) => chip?.querySelector<HTMLButtonElement>(`[data-move="${w}"]`) ?? null;
    const order = refocus.want === 'remove' ? ['remove', 'earlier', 'later'] : refocus.want === 'earlier' ? ['earlier', 'later'] : ['later', 'earlier'];
    const target = order.map(pick).find((b) => b !== null && !b.disabled);
    if (target !== undefined && target !== null) target.focus();
    else heading_.current?.focus();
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
  const change = (next: readonly string[], said: string): void => {
    setDraft(next);
    setReplaced(false);
    onDraft(sameOrder(next, members) ? null : next);
    setAnnounce(said);
  };
  const shift = (from: number, to: number, via?: 'earlier' | 'later'): void => {
    const id = draft[from];
    const next = move(draft, from, to);
    change(next, id === undefined ? '' : t('moved', { name: nameOf(id), position: to + 1, total: next.length }));
    if (via !== undefined) setRefocus({ index: to, want: via });
  };
  // A layer keeps at least one person (the API refuses an empty list); a person is added once (the picker offers only the others).
  const remove = (index: number): void => {
    const id = draft[index];
    if (id === undefined || draft.length <= 1) return;
    change(draft.filter((_, i) => i !== index), t('removed', { name: nameOf(id) }));
    setRefocus({ index, want: 'remove' });
  };
  const add = (id: string): void => {
    if (draft.length >= MAX_LAYER_MEMBERS || draft.includes(id)) return;
    change([...draft, id], t('added', { name: nameOf(id) }));
  };
  const candidates = people.filter((p) => !draft.includes(p.id));
  const full = draft.length >= MAX_LAYER_MEMBERS;
  const reset = (): void => { setDraft(members); setReplaced(false); onDraft(null); setAnnounce(''); heading_.current?.focus(); };
  const save = async (): Promise<void> => {
    if (await onSave(draft, base)) heading_.current?.focus();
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
  const warning = problem !== null && dirty && !problem.blocking ? problem.text : null;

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
              <Avatar initials={initials(name)} />
              <span className="oncall-chip-name">{name}</span>
              {canEdit ? (
                <span className="oncall-chip-tools">
                  <Button variant="ghost" className="oncall-chip-btn" data-move="earlier" icon={<ArrowLeft size={14} aria-hidden="true" />} aria-label={t('moveEarlier', { name })} disabled={busy || i === 0} onClick={() => { shift(i, i - 1, 'earlier'); }} />
                  <Button variant="ghost" className="oncall-chip-btn" data-move="later" icon={<ArrowRight size={14} aria-hidden="true" />} aria-label={t('moveLater', { name })} disabled={busy || i === draft.length - 1} onClick={() => { shift(i, i + 1, 'later'); }} />
                  <Button variant="ghost" className="oncall-chip-btn" data-move="remove" icon={<X size={14} aria-hidden="true" />} aria-label={t('removeMember', { name })} disabled={busy || draft.length <= 1} onClick={() => { remove(i); }} />
                  <span className="oncall-grip" aria-hidden="true" title={t('dragHandle', { name })}><DotsSixVertical size={16} /></span>
                </span>
              ) : null}
            </li>
          );
        })}
      </ol>
      <span className="oncall-quiet">{hint}</span>
      {canEdit && draft.length <= 1 && <span className="oncall-quiet">{t('lastMember')}</span>}
      {canEdit && (candidates.length > 0 || full) && (
        <AddMember label={addLabel} candidates={candidates} disabled={busy || full} hint={full ? t('membersFull', { max: MAX_LAYER_MEMBERS }) : undefined} onAdd={add} />
      )}
      <p role="status" className="dz-sr-only">{announce}</p>
      {replaced && canEdit && <p role="alert" className="oncall-problem">{t('orderReplaced')}</p>}
      {dirty && canEdit && <span className="oncall-quiet">{t('rotationNow')}</span>}
      {problem !== null && dirty && problem.blocking && <p role="alert" className="oncall-problem">{problem.text}</p>}
      {/* A problem the screen is not sure of is a warning (Save stays enabled), not an error: a quiet notice in a polite live region that
          stays mounted (a region that appears with its text is often not read); empty, it is visually hidden and takes no gap. */}
      <div role="status" className={warning === null ? 'dz-sr-only' : undefined}>
        {warning !== null && <Banner tone="notice" icon={<Warning size={20} />} title={warning} />}
      </div>
      {canEdit && dirty && (
        <div className="oncall-rotation-actions">
          <Button variant="ghost" onClick={reset} disabled={busy}>{t('resetOrder')}</Button>
          <Button variant="primary" onClick={() => { void save(); }} loading={busy} disabled={problem?.blocking === true}>{t('saveOrder')}</Button>
        </div>
      )}
    </div>
  );
}
