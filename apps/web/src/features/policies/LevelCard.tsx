import { Button } from '@dozor/ui/button';
import { Input } from '@dozor/ui/input';
import { Select } from '@dozor/ui/select';
import { Tag } from '@dozor/ui/tag';
import { ArrowDown } from '@phosphor-icons/react/dist/ssr/ArrowDown';
import { ArrowUp } from '@phosphor-icons/react/dist/ssr/ArrowUp';
import { Plus } from '@phosphor-icons/react/dist/ssr/Plus';
import { Timer } from '@phosphor-icons/react/dist/ssr/Timer';
import { Trash } from '@phosphor-icons/react/dist/ssr/Trash';
import { WarningCircle } from '@phosphor-icons/react/dist/ssr/WarningCircle';
import { X } from '@phosphor-icons/react/dist/ssr/X';
import { useId, useState } from 'react';
import { messages } from './messages';
import { MAX_TARGETS_PER_LEVEL, type Directory, type LevelDraft } from './model';
import { issueText, layerText, parseTargetValue, targetValue, targetView } from './present';

export interface LevelCardProps {
  /** 0-based. */
  index: number;
  count: number;
  level: LevelDraft;
  directory: Directory;
  readOnly: boolean;
  /** Names are not readable for this member (limited scope): placeholders instead of names. */
  opaque?: boolean;
  /** Error codes of this level (its own and its recipients'), shown only after a first save attempt. */
  levelErrors: readonly string[];
  delayError: boolean;
  onChange: (next: LevelDraft) => void;
  onMove: (to: number) => void;
  onRemove: () => void;
}

/** One level of R2: its recipients (who and how), and below it the wait before the next level. The drag handle of the mockup is the two arrow buttons. */
export function LevelCard({ index, count, level, directory, readOnly, opaque = false, levelErrors, delayError, onChange, onMove, onRemove }: LevelCardProps) {
  const t = messages.useT();
  const n = index + 1;
  const last = index === count - 1;
  const [pick, setPick] = useState('');
  const errorId = useId();
  const delayErrorId = useId();
  const full = level.targets.length >= MAX_TARGETS_PER_LEVEL;
  const taken = new Set(level.targets.map(targetValue));

  const add = (): void => {
    const target = parseTargetValue(pick);
    if (target === null || full) return;
    onChange({ ...level, targets: [...level.targets, target] });
    setPick('');
  };
  const removeAt = (i: number): void => { onChange({ ...level, targets: level.targets.filter((_, j) => j !== i) }); };

  const scheduleOptions = directory.schedules.flatMap((s) =>
    (['primary', 'secondary'] as const).filter((k) => s.schedule.layers.some((l) => l.kind === k)).map((k) => ({ value: targetValue({ type: 'schedule', scheduleId: s.id, layer: k }), label: `${s.name}, ${layerText(k, t)}` })),
  );
  const personOptions = directory.people.map((p) => ({ value: targetValue({ type: 'user', userId: p.id }), label: p.name }));
  const channelOptions = directory.channels.map((c) => ({ value: targetValue({ type: 'channel', channelId: c.id }), label: c.enabled ? c.name : `${c.name} (${t('channelOff')})` }));
  const options = (list: readonly { value: string; label: string }[]) => list.filter((o) => !taken.has(o.value)).map((o) => <option key={o.value} value={o.value}>{o.label}</option>);

  return (
    <div className="policies-level" data-level-key={level.key}>
      <div className={levelErrors.length > 0 ? 'policies-card policies-card-bad' : 'policies-card'}>
        <div className="policies-card-head">
          <span className="policies-num" aria-hidden="true">{n}</span>
          <h3 className="policies-card-title">{t('levelTitle', { n })}</h3>
          {!readOnly && (
            <span className="policies-card-tools">
              <Button variant="ghost" icon={<ArrowUp size={16} aria-hidden="true" />} aria-label={t('moveUp', { n })} data-move="up" disabled={index === 0} onClick={() => { onMove(index - 1); }} />
              <Button variant="ghost" icon={<ArrowDown size={16} aria-hidden="true" />} aria-label={t('moveDown', { n })} data-move="down" disabled={last} onClick={() => { onMove(index + 1); }} />
              <Button variant="ghost" icon={<Trash size={16} aria-hidden="true" />} aria-label={t('removeLevel', { n })} disabled={count <= 1} onClick={onRemove} />
            </span>
          )}
        </div>
        <ul className="policies-targets" aria-label={t('targetsLabel', { n })} aria-describedby={levelErrors.length > 0 ? errorId : undefined}>
          {level.targets.length === 0 && <li className="policies-quiet dz-text-muted">{t('noTargets')}</li>}
          {level.targets.map((target, i) => {
            const v = targetView(target, directory, t, opaque);
            return (
              <li key={targetValue(target)}>
                <Tag variant={v.problem ? 'accent' : 'neutral'} className="policies-target">
                  {v.icon}
                  <span>{v.text}</span>
                  {!readOnly && (
                    <button type="button" className="policies-target-x" aria-label={t('removeTarget', { name: v.text })} onClick={() => { removeAt(i); }}>
                      <X size={12} aria-hidden="true" />
                    </button>
                  )}
                </Tag>
              </li>
            );
          })}
        </ul>
        {!readOnly && (
          <div className="policies-add">
            <Select aria-label={t('addTargetLabel', { n })} aria-describedby={levelErrors.length > 0 ? errorId : undefined} value={pick} disabled={full} onChange={(e) => { setPick(e.target.value); }}>
              <option value="">{t('pick')}</option>
              <optgroup label={t('groupSchedules')}>{options(scheduleOptions)}</optgroup>
              <optgroup label={t('groupPeople')}>{options(personOptions)}</optgroup>
              <optgroup label={t('groupChannels')}>{options(channelOptions)}</optgroup>
            </Select>
            <Button variant="secondary" icon={<Plus size={16} aria-hidden="true" />} disabled={pick === '' || full} onClick={add}>{t('addTarget')}</Button>
          </div>
        )}
        {full && <p className="policies-quiet dz-text-muted">{t('targetsLimit', { max: MAX_TARGETS_PER_LEVEL })}</p>}
        {levelErrors.length > 0 && (
          <ul id={errorId} className="policies-errors">
            {levelErrors.map((code) => <li key={code}><WarningCircle size={14} aria-hidden="true" /> {issueText(code, t)}</li>)}
          </ul>
        )}
      </div>
      {!last && (
        <div className="policies-gap">
          <span className="policies-gap-line" aria-hidden="true" />
          <Timer size={16} aria-hidden="true" />
          <span>{t('delayBefore')}</span>
          <Input
            className="policies-num-input"
            inputMode="numeric"
            aria-label={t('delayAria', { next: n + 1 })}
            invalid={delayError}
            aria-describedby={delayError ? delayErrorId : undefined}
            value={level.delayMin}
            readOnly={readOnly}
            onChange={(e) => { onChange({ ...level, delayMin: e.target.value }); }}
          />
          <span>{t('delayAfter', { next: n + 1 })}</span>
          {delayError && <span id={delayErrorId} className="policies-gap-error" role="alert"><WarningCircle size={14} aria-hidden="true" /> {issueText('delay_out_of_range', t)}</span>}
        </div>
      )}
    </div>
  );
}

