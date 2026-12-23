import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Dialog } from '@dozor/ui/dialog';
import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { Plus } from '@phosphor-icons/react/dist/ssr/Plus';
import { X } from '@phosphor-icons/react/dist/ssr/X';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { isAbort } from '../../app/public';
import { checkSettings, draftOf, MAX_RESTRICTIONS, sameSettings, settingsFailure, type SettingsContext, type SettingsDraft, type SettingsFailure, type SettingsField } from './layerSettings';
import { messages, type MessageKey } from './messages';
import { mayHaveBeenApplied } from './OverrideDialog';
import { HandoffSection } from './HandoffSection';
import { FORM_DEFAULTS } from './ScheduleDialog';
import { settingsOf, type LayerRow, type OnCallSource, type ScheduleRow } from './source';

/** A time the time input can show (`HH:MM` or `HH:MM:SS` of a day); anything else stored (`24:00` as an end) is edited as text. */
const TIME_INPUT = /^([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/;
const inputType = (value: string): 'time' | 'text' => (value === '' || TIME_INPUT.test(value) ? 'time' : 'text');

export interface LayerSettingsDialogProps {
  readonly source: OnCallSource;
  readonly row: ScheduleRow;
  /** The layer as stored now (a refresh passes the new one). */
  readonly layer: LayerRow;
  /** The name of the layer (already translated). */
  readonly layerName: string;
  /** What the Q-40 check of the draft sees (the same as a new order). */
  readonly context: SettingsContext;
  readonly onClose: () => void;
  /** The data must be read again (a refusal from changed data, or an unknown outcome). */
  readonly onStale: () => void;
  readonly onDone: (row: ScheduleRow) => void;
  /** The handover of the schedule was saved (T-429): the dialog stays open, the page shows the stored schedule. */
  readonly onHandoffSaved: (row: ScheduleRow) => void;
}

/**
 * The settings of one layer (T-387): the shift length, the lag (the reserve layer only; the primary keeps what is stored, as a new
 * schedule makes it), and the "only Critical" windows (up to MAX_RESTRICTIONS). The R1 mockup only states them ("смена 7 дней ·
 * передача в пт 10:00", "Ночью 00:00–08:00 только Critical"): the form is this client's own. One PUT with the settings this form started
 * from as the version; when the stored settings change under it (a refresh, or the server's 409 conflict), the form shows the stored
 * ones and says so. The handoff day and time belong to the whole schedule: their section (HandoffSection, T-429) is a form of its own
 * below this one, with its own Save, and keeps the dialog open; a save of either waits for the other. A layer with a restriction this
 * client cannot read (`restrictionsUnread`) is shown locked with the reason: its version cannot be sent, every save would be a 409.
 */
export function LayerSettingsDialog({ source, row, layer, layerName, context, onClose, onStale, onDone, onHandoffSaved }: LayerSettingsDialogProps) {
  const t = messages.useT();
  const [handoffBusy, setHandoffBusy] = useState(false);
  const formId = useId();
  const form = useRef<HTMLFormElement>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const [draft, setDraft] = useState<SettingsDraft>(() => draftOf(layer));
  const [attempted, setAttempted] = useState(false);
  const [failure, setFailure] = useState<SettingsFailure | null>(null);
  const [serverField, setServerField] = useState<SettingsField | null>(null);
  const [busy, setBusy] = useState(false);
  const [replaced, setReplaced] = useState(false);
  const [focusTick, setFocusTick] = useState(0);
  const [announce, setAnnounce] = useState('');
  const nextKey = useRef(0);

  // The stored settings changed (a refresh after somebody else's save, or after the server's conflict): the form starts again from
  // them, never sends a version it did not show. (State adjusted while rendering: the React pattern for "reset on a prop change".)
  const stored = settingsOf(layer);
  const [base, setBase] = useState(stored);
  if (!sameSettings(base, stored)) {
    setBase(stored);
    setDraft(draftOf(layer));
    setReplaced(true);
    setServerField(null);
    setAttempted(false);
  }

  const check = useMemo(() => checkSettings(draft, row, layer.kind, base, context), [draft, row, layer.kind, base, context]);

  useEffect(() => {
    if (focusTick === 0) return;
    form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [focusTick]);

  const change = (next: SettingsDraft, field: SettingsField | 'windows'): void => {
    setDraft(next);
    setReplaced(false);
    if (serverField !== null && (field === serverField || (field === 'windows' && typeof serverField === 'number'))) setServerField(null);
  };
  const errorOf = (field: 'rotationDays' | 'offsetDays'): string | undefined => {
    if (serverField === field) return t('createServerField');
    const key: MessageKey | undefined = check.fields[field];
    return attempted && key !== undefined ? t(key) : undefined;
  };
  // the error of a window is attached to the input it is about (the server names the window only: its start carries it)
  const windowErrorOf = (index: number, at: 'from' | 'to'): string | undefined => {
    if (serverField === index) return at === 'from' ? t('createServerField') : undefined;
    const problem = check.fields.windows[index];
    return attempted && problem?.at === at ? t(problem.key) : undefined;
  };
  // a restriction this client cannot read: nothing here can be saved, so nothing is editable
  const locked = layer.restrictionsUnread === true;
  const setWindow = (index: number, patch: { from?: string; to?: string }): void => {
    change({ ...draft, windows: draft.windows.map((w, i) => (i === index ? { ...w, ...patch } : w)) }, index);
  };
  const addWindow = (): void => {
    if (draft.windows.length >= MAX_RESTRICTIONS) return;
    nextKey.current += 1;
    change({ ...draft, windows: [...draft.windows, { key: `n${String(nextKey.current)}`, from: FORM_DEFAULTS.nightFrom, to: FORM_DEFAULTS.nightTo }] }, 'windows');
    setAnnounce(t('settingsWindow', { n: draft.windows.length + 1 }));
  };
  const removeWindow = (index: number): void => {
    change({ ...draft, windows: draft.windows.filter((_, i) => i !== index) }, 'windows');
    setAnnounce('');
  };

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (busy || handoffBusy) return;
    if (check.input === null) {
      setAttempted(true);
      setFocusTick((n) => n + 1);
      return;
    }
    if (!check.changed) return;
    setFailure(null);
    setServerField(null);
    setBusy(true);
    try {
      const saved = await source.updateLayerSettings(row.id, layer.kind, check.input, base);
      onDone(saved);
    } catch (error) {
      if (!isAbort(error)) {
        const f = settingsFailure(error, mayHaveBeenApplied);
        if (f.refresh) onStale();
        if (mounted.current) {
          setFailure(f);
          setServerField(f.field);
          if (f.field !== null) setFocusTick((n) => n + 1);
        }
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const full = draft.windows.length >= MAX_RESTRICTIONS;
  // a problem of the whole draft shows as soon as the fields are right (Q-40 is the one met while changing the length or the lag)
  const whole = check.fields.rotationDays === undefined && check.fields.offsetDays === undefined && check.fields.windows.every((w) => w === undefined) ? check.whole : null;
  const title = t('settingsTitle', { layer: layerName });

  return (
    <Dialog
      open
      onClose={onClose}
      title={title}
      className="oncall-create"
      actions={
        <>
          <Button variant="ghost" onClick={onClose}>{t('cancel')}</Button>
          <Button variant="primary" type="submit" form={formId} loading={busy} disabled={handoffBusy || !check.changed || whole?.blocking === true}>{t('settingsSave')}</Button>
        </>
      }
    >
      <form id={formId} ref={form} className="oncall-form" aria-label={title} onSubmit={(e) => { void submit(e); }} noValidate>
        <p className="oncall-quiet">{t('settingsIntro')}</p>
        {failure !== null && <Banner tone="problem" announce="assertive" title={t(failure.key)} />}
        {replaced && failure?.key !== 'settingsConflict' && <p role="alert" className="oncall-problem">{t('settingsReplaced')}</p>}
        <div className="oncall-form-row">
          <Field label={t('fieldRotation')} required error={errorOf('rotationDays')}>
            {(c) => <Input {...c} inputMode="numeric" value={draft.rotationDays} maxLength={3} disabled={busy || locked} onChange={(e) => { change({ ...draft, rotationDays: e.target.value }, 'rotationDays'); }} />}
          </Field>
          {layer.kind === 'secondary' && (
            <Field label={t('fieldOffset')} required error={errorOf('offsetDays')}>
              {(c) => <Input {...c} inputMode="numeric" value={draft.offsetDays} maxLength={3} disabled={busy || locked} onChange={(e) => { change({ ...draft, offsetDays: e.target.value }, 'offsetDays'); }} />}
            </Field>
          )}
        </div>
        <fieldset className="oncall-fieldset">
          <legend>{t('settingsWindows')}</legend>
          <p className="oncall-quiet">{t('settingsWindowsHint')}</p>
          {draft.windows.length === 0 && <p className="oncall-quiet">{t('settingsWindowsNone')}</p>}
          {draft.windows.map((w, i) => {
            const n = i + 1;
            return (
              <div key={w.key} className="oncall-window" role="group" aria-label={t('settingsWindow', { n })}>
                <Field label={t('fieldNightFrom')} error={windowErrorOf(i, 'from')}>
                  {(c) => <Input {...c} type={inputType(w.from)} value={w.from} disabled={busy || locked} onChange={(e) => { setWindow(i, { from: e.target.value }); }} />}
                </Field>
                <Field label={t('fieldNightTo')} error={windowErrorOf(i, 'to')}>
                  {(c) => <Input {...c} type={inputType(w.to)} value={w.to} disabled={busy || locked} onChange={(e) => { setWindow(i, { to: e.target.value }); }} />}
                </Field>
                <Button variant="ghost" className="oncall-window-remove" icon={<X size={16} aria-hidden="true" />} aria-label={t('settingsRemoveWindow', { n })} disabled={busy || locked} onClick={() => { removeWindow(i); }} />
              </div>
            );
          })}
          <span className="oncall-window-add">
            <Button variant="ghost" icon={<Plus size={16} aria-hidden="true" />} disabled={busy || full || locked} onClick={addWindow}>{t('settingsAddWindow')}</Button>
          </span>
          {full && <p className="oncall-quiet">{t('settingsWindowsFull', { max: MAX_RESTRICTIONS })}</p>}
        </fieldset>
        {whole !== null && <p role="alert" className="oncall-problem">{t(whole.key)}</p>}
        {!check.changed && !locked && <p className="oncall-quiet">{t('settingsUnchanged')}</p>}
        <p role="status" className="dz-sr-only">{announce}</p>
      </form>
      {/* the handover of the whole schedule: its own form, so that Enter in it never submits the settings of the layer */}
      <HandoffSection source={source} row={row} disabled={busy} onBusy={setHandoffBusy} onStale={onStale} onSaved={onHandoffSaved} />
    </Dialog>
  );
}
