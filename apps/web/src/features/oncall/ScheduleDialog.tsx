import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Checkbox } from '@dozor/ui/checkbox';
import { Dialog } from '@dozor/ui/dialog';
import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { Select } from '@dozor/ui/select';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { isAbort, useActionKey, useI18n } from '../../app/public';
import { AddMember, MemberList } from './Members';
import { messages, type MessageKey } from './messages';
import { checkDraft, createFailure, lastHandoffDate, MAX_LAYER_MEMBERS, zoneOptions, type CreateFailure, type DraftField, type ScheduleDraft } from './newSchedule';
import { mayHaveBeenApplied } from './OverrideDialog';
import { weekdayName } from './present';
import type { OnCallSource, PersonRow, ScheduleRow } from './source';

/**
 * Prefill of the form: the R1 mockup ("еженедельно, пт 10:00", a 7-day shift, a reserve a week behind, only Critical 00:00-08:00).
 * The user changes any of it; nothing here is a rule.
 */
export const FORM_DEFAULTS = { handoffDow: 5, handoffTime: '10:00', rotationDays: '7', offsetDays: '7', nightFrom: '00:00', nightTo: '08:00' } as const;

export interface ScheduleDialogProps {
  readonly source: OnCallSource;
  /** The members of the company who may be put on call. */
  readonly people: readonly PersonRow[];
  /** The zone the form starts with (the viewer's). */
  readonly timeZone: string;
  readonly now: number;
  readonly onClose: () => void;
  /** The outcome is unknown: the list must be read again. */
  readonly onStale: () => void;
  readonly onDone: (row: ScheduleRow) => void;
}

/**
 * The new-schedule form (`POST /schedules`). The R1 mockup draws only the "+ Расписание" button, not the form: the fields are the ones of
 * the contract (CreateScheduleRequest), the words those of R1. Every problem is shown at its field after a try, and the first one takes
 * the focus; a refusal of the server marks the field it names. Escape and Cancel close it, the shared Dialog returns the focus.
 */
export function ScheduleDialog({ source, people, timeZone, now, onClose, onStale, onDone }: ScheduleDialogProps) {
  const t = messages.useT();
  const { locale } = useI18n();
  const formId = useId();
  const action = useActionKey();
  const form = useRef<HTMLFormElement>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const [draft, setDraft] = useState<ScheduleDraft>(() => ({
    name: '',
    team: '',
    timezone: timeZone,
    handoffDow: FORM_DEFAULTS.handoffDow,
    handoffTime: FORM_DEFAULTS.handoffTime,
    anchorDate: lastHandoffDate(now, timeZone, FORM_DEFAULTS.handoffDow) ?? '',
    rotationDays: FORM_DEFAULTS.rotationDays,
    primary: [],
    reserve: false,
    reserveMembers: [],
    offsetDays: FORM_DEFAULTS.offsetDays,
    night: false,
    nightFrom: FORM_DEFAULTS.nightFrom,
    nightTo: FORM_DEFAULTS.nightTo,
  }));
  // the start date follows the handoff day and the zone until the user picks one
  const [anchorTouched, setAnchorTouched] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const [failure, setFailure] = useState<CreateFailure | null>(null);
  const [serverField, setServerField] = useState<CreateFailure['field']>(null);
  const [busy, setBusy] = useState(false);
  const [announce, setAnnounce] = useState('');
  const [focusTick, setFocusTick] = useState(0);

  const known = useMemo(() => new Set(people.map((p) => p.id)), [people]);
  const check = useMemo(() => checkDraft(draft, known, now), [draft, known, now]);
  const zones = useMemo(() => zoneOptions(draft.timezone), [draft.timezone]);
  const nameOf = (id: string): string => people.find((p) => p.id === id)?.name ?? t('unknownPerson');

  // after a try (or a refusal that names a field) the first marked field takes the focus
  useEffect(() => {
    if (focusTick === 0) return;
    form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [focusTick]);

  const change = (patch: Partial<ScheduleDraft>, fields: readonly DraftField[]): void => {
    setDraft((d) => {
      const next = { ...d, ...patch };
      if (!anchorTouched && (patch.handoffDow !== undefined || patch.timezone !== undefined)) {
        const anchor = lastHandoffDate(now, next.timezone, next.handoffDow);
        if (anchor !== null) return { ...next, anchorDate: anchor };
      }
      return next;
    });
    if (serverField !== null && fields.includes(serverField.name)) setServerField(null);
  };
  const errorOf = (field: DraftField): string | undefined => {
    if (serverField?.name === field) return t(serverField.key);
    const key: MessageKey | undefined = check.fields[field];
    return attempted && key !== undefined ? t(key) : undefined;
  };

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (busy) return;
    if (check.input === null) {
      setAttempted(true);
      setFocusTick((n) => n + 1);
      return;
    }
    const sent = check.input.layers.map((l) => l.kind);
    setFailure(null);
    setServerField(null);
    setBusy(true);
    try {
      const row = await source.createSchedule(check.input, action.key());
      action.settle();
      onDone(row);
    } catch (error) {
      action.settle(error);
      if (!isAbort(error)) {
        const f = createFailure(error, sent, mayHaveBeenApplied);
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

  const members = (list: readonly string[]) => people.filter((p) => !list.includes(p.id));
  const legendPrimary = t('layerPrimary');
  const legendReserve = t('layerReserve');
  const days = [1, 2, 3, 4, 5, 6, 7];
  // a problem of the whole draft shows as soon as the fields are right (Q-40 is the one the user is likely to meet while choosing people)
  const whole = Object.keys(check.fields).length === 0 ? check.whole : null;

  return (
    <Dialog
      open
      onClose={onClose}
      title={t('createTitle')}
      className="oncall-create"
      actions={
        <>
          <Button variant="ghost" onClick={onClose}>{t('cancel')}</Button>
          <Button variant="primary" type="submit" form={formId} loading={busy}>{t('createSave')}</Button>
        </>
      }
    >
      <form id={formId} ref={form} className="oncall-form" onSubmit={(e) => { void submit(e); }} noValidate>
        <p className="oncall-quiet">{t('createIntro')}</p>
        {failure !== null && <Banner tone="problem" announce="assertive" title={t(failure.key)} />}
        <Field label={t('fieldName')} required error={errorOf('name')}>
          {(c) => <Input {...c} value={draft.name} maxLength={200} autoComplete="off" disabled={busy} onChange={(e) => { change({ name: e.target.value }, ['name']); }} />}
        </Field>
        <Field label={t('fieldTeam')} hint={t('hintTeam')} error={errorOf('team')}>
          {(c) => <Input {...c} value={draft.team} maxLength={200} autoComplete="off" disabled={busy} onChange={(e) => { change({ team: e.target.value }, ['team']); }} />}
        </Field>
        <Field label={t('fieldZone')} required error={errorOf('timezone')}>
          {(c) => (
            <Select {...c} value={draft.timezone} disabled={busy} onChange={(e) => { change({ timezone: e.target.value }, ['timezone', 'anchorDate']); }}>
              {draft.timezone === '' && <option value="">{t('create_zone')}</option>}
              {zones.map((z) => <option key={z} value={z}>{z}</option>)}
            </Select>
          )}
        </Field>
        <div className="oncall-form-row">
          <Field label={t('fieldHandoffDay')} required error={errorOf('handoffDow')}>
            {(c) => (
              <Select {...c} value={String(draft.handoffDow)} disabled={busy} onChange={(e) => { change({ handoffDow: Number(e.target.value) }, ['handoffDow', 'anchorDate']); }}>
                {days.map((d) => <option key={d} value={String(d)}>{weekdayName(locale, d, 'long')}</option>)}
              </Select>
            )}
          </Field>
          <Field label={t('fieldHandoffTime')} required error={errorOf('handoffTime')}>
            {(c) => <Input {...c} type="time" value={draft.handoffTime} disabled={busy} onChange={(e) => { change({ handoffTime: e.target.value }, ['handoffTime']); }} />}
          </Field>
        </div>
        <div className="oncall-form-row">
          <Field label={t('fieldAnchor')} required hint={t('hintAnchor')} error={errorOf('anchorDate')}>
            {(c) => <Input {...c} type="date" value={draft.anchorDate} disabled={busy} onChange={(e) => { setAnchorTouched(true); change({ anchorDate: e.target.value }, ['anchorDate']); }} />}
          </Field>
          <Field label={t('fieldRotation')} required error={errorOf('rotationDays')}>
            {(c) => <Input {...c} inputMode="numeric" value={draft.rotationDays} maxLength={3} disabled={busy} onChange={(e) => { change({ rotationDays: e.target.value }, ['rotationDays']); }} />}
          </Field>
        </div>

        <fieldset className="oncall-fieldset">
          <legend>{t('layerPrimaryLegend')}</legend>
          <MemberList
            label={t('membersOf', { layer: legendPrimary })}
            members={draft.primary}
            nameOf={nameOf}
            disabled={busy}
            onChange={(next, said) => { change({ primary: next }, ['primary']); setAnnounce(said); }}
          />
          <AddMember
            label={t('addPersonLayer', { layer: legendPrimary })}
            candidates={members(draft.primary)}
            disabled={busy || draft.primary.length >= MAX_LAYER_MEMBERS}
            hint={draft.primary.length >= MAX_LAYER_MEMBERS ? t('membersFull', { max: MAX_LAYER_MEMBERS }) : undefined}
            error={errorOf('primary')}
            onAdd={(id) => { change({ primary: [...draft.primary, id] }, ['primary']); setAnnounce(t('added', { name: nameOf(id) })); }}
          />
          <Checkbox label={t('nightToggle')} checked={draft.night} disabled={busy} onChange={(e) => { change({ night: e.target.checked }, ['night']); }} />
          {draft.night && (
            <>
              <div className="oncall-form-row">
                <Field label={t('fieldNightFrom')}>
                  {(c) => <Input {...c} type="time" value={draft.nightFrom} disabled={busy} onChange={(e) => { change({ nightFrom: e.target.value }, ['night']); }} />}
                </Field>
                <Field label={t('fieldNightTo')} error={errorOf('night')}>
                  {(c) => <Input {...c} type="time" value={draft.nightTo} disabled={busy} onChange={(e) => { change({ nightTo: e.target.value }, ['night']); }} />}
                </Field>
              </div>
              <p className="oncall-quiet">{t('hintNight')}</p>
            </>
          )}
        </fieldset>

        <Checkbox label={t('reserveToggle')} checked={draft.reserve} disabled={busy} onChange={(e) => { change({ reserve: e.target.checked }, ['reserveMembers', 'offsetDays']); }} />
        <p className="oncall-quiet">{t('reserveHint')}</p>
        {draft.reserve && (
          <fieldset className="oncall-fieldset">
            <legend>{t('layerReserveLegend')}</legend>
            <MemberList
              label={t('membersOf', { layer: legendReserve })}
              members={draft.reserveMembers}
              nameOf={nameOf}
              disabled={busy}
              onChange={(next, said) => { change({ reserveMembers: next }, ['reserveMembers']); setAnnounce(said); }}
            />
            <AddMember
              label={t('addPersonLayer', { layer: legendReserve })}
              candidates={members(draft.reserveMembers)}
              disabled={busy || draft.reserveMembers.length >= MAX_LAYER_MEMBERS}
              hint={draft.reserveMembers.length >= MAX_LAYER_MEMBERS ? t('membersFull', { max: MAX_LAYER_MEMBERS }) : undefined}
              error={errorOf('reserveMembers')}
              onAdd={(id) => { change({ reserveMembers: [...draft.reserveMembers, id] }, ['reserveMembers']); setAnnounce(t('added', { name: nameOf(id) })); }}
            />
            <Field label={t('fieldOffset')} required error={errorOf('offsetDays')}>
              {(c) => <Input {...c} inputMode="numeric" value={draft.offsetDays} maxLength={3} disabled={busy} onChange={(e) => { change({ offsetDays: e.target.value }, ['offsetDays']); }} />}
            </Field>
          </fieldset>
        )}
        {whole !== null && <p role="alert" className="oncall-problem">{t(whole)}</p>}
        <p role="status" className="dz-sr-only">{announce}</p>
      </form>
    </Dialog>
  );
}
