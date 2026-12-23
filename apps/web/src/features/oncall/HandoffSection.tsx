import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { Select } from '@dozor/ui/select';
import { useEffect, useMemo, useRef, useState } from 'react';
import { isAbort, useI18n } from '../../app/public';
import { checkHandoff, handoffDraftOf, handoffFailure, sameHandoff, type HandoffDraft, type HandoffFailure, type HandoffField } from './handoff';
import { messages } from './messages';
import { mayHaveBeenApplied } from './OverrideDialog';
import { weekdayName } from './present';
import { handoffOf, type HandoffInput, type OnCallSource, type ScheduleRow } from './source';

const DAYS = [1, 2, 3, 4, 5, 6, 7] as const;

export interface HandoffSectionProps {
  readonly source: OnCallSource;
  /** The schedule as stored now (a refresh passes the new one). */
  readonly row: ScheduleRow;
  /** Another save of the dialog is running. */
  readonly disabled: boolean;
  readonly onBusy: (busy: boolean) => void;
  /** The data must be read again (a refusal from changed data, or an unknown outcome). */
  readonly onStale: () => void;
  /** The schedule as stored after the change (the moved anchor, the turned lists). */
  readonly onSaved: (row: ScheduleRow) => void;
}

/**
 * The handover day and time of the whole schedule (T-429), a part of the settings dialog of a layer: the R1 mockup states it next to the
 * shift length ("смена 7 дней · передача в пт 10:00"). It is a form of its own with its own Save, a PATCH of the schedule with the
 * handover this section started from as the version; the settings of the layer are saved by the dialog's own button and form. The warning says what the owner decided
 * (Q-139, Q-142): from the next handover, the person on call now stays on, the order goes on, past shifts redraw.
 */
export function HandoffSection({ source, row, disabled, onBusy, onStale, onSaved }: HandoffSectionProps) {
  const t = messages.useT();
  const { locale } = useI18n();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const stored = handoffOf(row);
  const [base, setBase] = useState(stored);
  const [draft, setDraft] = useState<HandoffDraft>(() => handoffDraftOf(stored));
  const [attempted, setAttempted] = useState(false);
  const [failure, setFailure] = useState<HandoffFailure | null>(null);
  const [serverField, setServerField] = useState<HandoffField | null>(null);
  const [replaced, setReplaced] = useState(false);
  /** The handover this section saved last: when the stored one becomes it, that is this section's own change, not somebody else's. */
  const [saved, setSaved] = useState<HandoffInput | null>(null);
  const [busy, setBusy] = useState(false);
  // The stored handover changed (this section's own save, somebody else's after a refresh, the server's conflict): the section starts
  // again from it, never sends a version it did not show. (State adjusted while rendering: the React pattern for "reset on a prop change".)
  if (!sameHandoff(base, stored)) {
    const own = saved !== null && sameHandoff(saved, stored);
    setBase(stored);
    setDraft(handoffDraftOf(stored));
    setReplaced(!own);
    if (!own) setSaved(null);
    setServerField(null);
    setAttempted(false);
  }

  const check = useMemo(() => checkHandoff(draft, base), [draft, base]);
  const change = (next: HandoffDraft, field: HandoffField): void => {
    setDraft(next);
    setReplaced(false);
    setSaved(null);
    if (serverField === field) setServerField(null);
  };
  const errorOf = (field: HandoffField): string | undefined => {
    if (serverField === field) return t('createServerField');
    const key = check.fields[field];
    return attempted && key !== undefined ? t(key) : undefined;
  };

  const save = async (): Promise<void> => {
    if (busy || disabled) return;
    if (check.input === null) {
      setAttempted(true);
      return;
    }
    if (!check.changed) return;
    setFailure(null);
    setServerField(null);
    setBusy(true);
    onBusy(true);
    try {
      const answer = await source.updateHandoff(row.id, check.input, base);
      if (mounted.current) setSaved(handoffOf(answer));
      onSaved(answer);
    } catch (error) {
      if (!isAbort(error)) {
        const f = handoffFailure(error, mayHaveBeenApplied);
        if (f.refresh) onStale();
        if (mounted.current) {
          setFailure(f);
          setServerField(f.field);
        }
      }
    } finally {
      if (mounted.current) setBusy(false);
      onBusy(false);
    }
  };

  const off = busy || disabled;
  // A form of its own, outside the form of the layer: Enter in the time field saves the handover, never the settings of the layer.
  // (No accessible name: the fieldset's legend names the group, and the dialog keeps one landmark form.)
  return (
    <form className="oncall-form" onSubmit={(e) => { e.preventDefault(); void save(); }} noValidate>
      <fieldset className="oncall-fieldset">
        <legend>{t('handoffLegend')}</legend>
        <p className="oncall-quiet">{t('handoffHint')}</p>
        <p className="oncall-quiet">{t('handoffWarning')}</p>
        {failure !== null && <Banner tone="problem" announce="assertive" title={t(failure.key)} />}
        {replaced && failure?.key !== 'handoffConflict' && <p role="alert" className="oncall-problem">{t('handoffReplaced')}</p>}
        <div className="oncall-form-row">
          <Field label={t('fieldHandoffDay')} required error={errorOf('dow')}>
            {(c) => (
              <Select {...c} value={String(draft.dow)} disabled={off} onChange={(e) => { change({ ...draft, dow: Number(e.target.value) }, 'dow'); }}>
                {DAYS.map((d) => <option key={d} value={String(d)}>{weekdayName(locale, d, 'long')}</option>)}
              </Select>
            )}
          </Field>
          <Field label={t('fieldHandoffTime')} required error={errorOf('time')}>
            {(c) => <Input {...c} type="time" value={draft.time} disabled={off} onChange={(e) => { change({ ...draft, time: e.target.value }, 'time'); }} />}
          </Field>
        </div>
        <span className="oncall-window-add">
          <Button variant="ghost" type="submit" loading={busy} disabled={disabled || !check.changed}>{t('handoffSave')}</Button>
        </span>
        {saved !== null && <p className="oncall-quiet">{t('handoffSaved')}</p>}
      </fieldset>
    </form>
  );
}
