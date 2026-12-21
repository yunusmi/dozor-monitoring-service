import { Button } from '@dozor/ui/button';
import { Field } from '@dozor/ui/field';
import { Select } from '@dozor/ui/select';
import { ArrowLeft } from '@phosphor-icons/react/dist/ssr/ArrowLeft';
import { ArrowRight } from '@phosphor-icons/react/dist/ssr/ArrowRight';
import { Plus } from '@phosphor-icons/react/dist/ssr/Plus';
import { X } from '@phosphor-icons/react/dist/ssr/X';
import { useEffect, useRef, useState } from 'react';
import { Avatar } from './Avatar';
import { messages } from './messages';
import { initials, move } from './model';
import type { PersonRow } from './source';

export interface AddMemberProps {
  /** The label of the picker (already translated). */
  readonly label: string;
  /** Who may be added (already without the people of the layer). */
  readonly candidates: readonly PersonRow[];
  readonly disabled: boolean;
  /** Under the picker (already translated): a problem of the list it adds to; marks the picker invalid. */
  readonly error?: string | undefined;
  readonly hint?: string | undefined;
  readonly onAdd: (id: string) => void;
}

/**
 * Picks a person and adds them with a button. Not on `change` of the select: a keyboard user walks the options with the arrows, and some
 * browsers fire `change` on every step. After an add the picker is empty again and keeps the focus.
 */
export function AddMember({ label, candidates, disabled, error, hint, onAdd }: AddMemberProps) {
  const t = messages.useT();
  const [picked, setPicked] = useState('');
  const select = useRef<HTMLSelectElement>(null);
  const valid = candidates.some((p) => p.id === picked);
  // the person was added meanwhile (or left the list): the picker forgets them
  useEffect(() => {
    if (picked !== '' && !candidates.some((p) => p.id === picked)) setPicked('');
  }, [candidates, picked]);
  const add = (): void => {
    if (!valid || disabled) return;
    onAdd(picked);
    setPicked('');
    select.current?.focus();
  };
  return (
    <div className="oncall-add-row">
      <Field label={label} error={error} hint={hint}>
        {(c) => (
          <Select {...c} ref={select} value={picked} disabled={disabled} onChange={(e) => { setPicked(e.target.value); }}>
            <option value="">{t('personPlaceholder')}</option>
            {candidates.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </Select>
        )}
      </Field>
      <Button variant="secondary" icon={<Plus size={16} aria-hidden="true" />} disabled={disabled || !valid} onClick={add}>{t('addButton')}</Button>
    </div>
  );
}

export interface MemberListProps {
  /** The accessible name of the list. */
  readonly label: string;
  readonly members: readonly string[];
  readonly nameOf: (id: string) => string;
  readonly disabled: boolean;
  readonly onChange: (members: readonly string[], announcement: string) => void;
}

/**
 * The ordered people of a layer of a draft (the new-schedule form): earlier / later / remove per person. Nobody stands twice here (the
 * picker offers only people not in the list), so a person is the key. Focus never falls to the page: after a move it stays on an arrow of
 * the moved person, after a removal it goes to the next person (or the previous one, or the list).
 */
export function MemberList({ label, members, nameOf, disabled, onChange }: MemberListProps) {
  const t = messages.useT();
  const list = useRef<HTMLOListElement>(null);
  const [refocus, setRefocus] = useState<{ index: number; want: 'earlier' | 'later' | 'remove' } | null>(null);
  useEffect(() => {
    if (refocus === null) return;
    const items = list.current?.children;
    const chip = items?.item(Math.min(refocus.index, items.length - 1)) ?? null;
    const pick = (w: string) => chip?.querySelector<HTMLButtonElement>(`[data-act="${w}"]`) ?? null;
    const order = refocus.want === 'remove' ? ['remove'] : refocus.want === 'earlier' ? ['earlier', 'later', 'remove'] : ['later', 'earlier', 'remove'];
    const target = order.map(pick).find((b) => b !== null && !b.disabled);
    if (target !== undefined && target !== null) target.focus();
    else list.current?.focus();
    setRefocus(null);
  }, [refocus, members]);

  return (
    <>
    {members.length === 0 && <p className="oncall-quiet">{t('membersNone')}</p>}
    <ol className="oncall-chips" aria-label={label} ref={list} tabIndex={-1}>
      {members.map((id, i) => {
        const name = nameOf(id);
        return (
          <li key={id} className="oncall-chip">
            <Avatar initials={initials(name)} />
            <span className="oncall-chip-name">{name}</span>
            <span className="oncall-chip-tools">
              <Button variant="ghost" className="oncall-chip-btn" data-act="earlier" icon={<ArrowLeft size={14} aria-hidden="true" />} aria-label={t('moveEarlier', { name })} disabled={disabled || i === 0} onClick={() => {
                onChange(move(members, i, i - 1), t('moved', { name, position: i, total: members.length }));
                setRefocus({ index: i - 1, want: 'earlier' });
              }} />
              <Button variant="ghost" className="oncall-chip-btn" data-act="later" icon={<ArrowRight size={14} aria-hidden="true" />} aria-label={t('moveLater', { name })} disabled={disabled || i === members.length - 1} onClick={() => {
                onChange(move(members, i, i + 1), t('moved', { name, position: i + 2, total: members.length }));
                setRefocus({ index: i + 1, want: 'later' });
              }} />
              <Button variant="ghost" className="oncall-chip-btn" data-act="remove" icon={<X size={14} aria-hidden="true" />} aria-label={t('removeMember', { name })} disabled={disabled} onClick={() => {
                onChange(members.filter((_, j) => j !== i), t('removed', { name }));
                setRefocus({ index: i, want: 'remove' });
              }} />
            </span>
          </li>
        );
      })}
    </ol>
    </>
  );
}
