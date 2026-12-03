import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Dialog } from '@dozor/ui/dialog';
import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { Select } from '@dozor/ui/select';
import type { Schedule } from '@dozor/core/oncall';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { isAbort, isApiError, useActionKey, useI18n } from '../../app/public';
import { messages, type MessageKey } from './messages';
import { checkOverride, nextLocalHour, zonedInstant, zonedParts, type OverrideProblem } from './model';
import { formatInstant } from './present';
import type { OnCallSource, OverrideRow, PersonRow } from './source';

const PROBLEM_KEYS: Readonly<Record<OverrideProblem, MessageKey>> = {
  person: 'problem_person',
  range: 'problem_range',
  past: 'problem_past',
  tooLong: 'problem_tooLong',
  tooMany: 'problem_tooMany',
  invalidSchedule: 'problem_invalidSchedule',
  onVacation: 'problem_onVacation',
  noEffect: 'problem_noEffect',
  samePerson: 'problem_samePerson',
};

/** The call may have reached the server although no answer came (timeout, 5xx, an unreadable 2xx): "not saved" would be a guess. */
export function mayHaveBeenApplied(error: unknown): boolean {
  if (isApiError(error)) return error.mayHaveBeenApplied || error.status >= 500 || error.status === 408 || error.code === 'invalid_response';
  if (typeof error !== 'object' || error === null) return false;
  return ('mayHaveBeenApplied' in error && error.mayHaveBeenApplied === true) || ('name' in error && error.name === 'TimeoutError');
}

export function failureKey(error: unknown): MessageKey {
  if (isApiError(error)) {
    if (error.code === 'forbidden') return 'failForbidden';
    if (error.code === 'validation_failed') return 'failValidation';
  }
  return mayHaveBeenApplied(error) ? 'failMaybe' : 'failGeneric';
}

export interface OverrideDialogProps {
  readonly source: OnCallSource;
  readonly scheduleId: string;
  readonly timeZone: string;
  readonly viewerZone: string;
  /** The schedule as the screen computes it, with the current overrides and vacations. */
  readonly schedule: Schedule;
  readonly people: readonly PersonRow[];
  /** false (HTTP source): vacations and the list of overrides are unknown here, the checks that need them are advisory. */
  readonly complete: boolean;
  /** Wall-clock instants to start from (a clicked shift); null = from the next full hour for a day. */
  readonly initial: { readonly startsAt: number; readonly endsAt: number } | null;
  readonly now: number;
  readonly onClose: () => void;
  /** The outcome is unknown: the screen must read its data again. */
  readonly onStale: () => void;
  readonly onDone: (row: OverrideRow, name: string) => void;
}

export function OverrideDialog({ source, scheduleId, timeZone, viewerZone, schedule, people, complete, initial, now, onClose, onStale, onDone }: OverrideDialogProps) {
  const t = messages.useT();
  const { locale } = useI18n();
  const formId = useId();
  const action = useActionKey();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const start = initial?.startsAt ?? nextLocalHour(now, timeZone);
  const end = initial?.endsAt ?? start + 86_400_000;
  const [userId, setUserId] = useState('');
  const [from, setFrom] = useState(() => zonedParts(start, timeZone));
  const [to, setTo] = useState(() => zonedParts(end, timeZone));
  const [attempted, setAttempted] = useState(false);
  const [failure, setFailure] = useState<MessageKey | null>(null);
  const [busy, setBusy] = useState(false);

  const startsAt = zonedInstant(from.date, from.time, timeZone);
  const endsAt = zonedInstant(to.date, to.time, timeZone);
  const known = useMemo(() => new Set(people.map((p) => p.id)), [people]);
  const check = useMemo(
    () => checkOverride(schedule, startsAt === null || endsAt === null ? null : { userId, startsAt, endsAt }, now, known, complete),
    [schedule, startsAt, endsAt, userId, now, known, complete],
  );
  // the range itself is checked even before a person is chosen; the person only after a try
  const rangeBad = startsAt === null || endsAt === null || endsAt <= startsAt;
  const problem = !check.ok ? check.problem : null;
  const shown = problem !== null && (attempted || (userId !== '' && problem !== 'person') || (rangeBad && problem === 'range'));
  // a wall time inside a DST gap does not exist: the engine takes the time after the gap, and the user is told
  const shiftNotes = [
    { entered: from.time, at: startsAt, date: from.date },
    { entered: to.time, at: endsAt, date: to.date },
  ].flatMap((x) => {
    if (x.at === null) return [];
    const real = zonedParts(x.at, timeZone);
    return real.time === x.entered && real.date === x.date ? [] : [{ entered: `${x.date} ${x.entered}`, actual: `${real.date} ${real.time}` }];
  });
  const name = people.find((p) => p.id === userId)?.name ?? '';
  const mine = viewerZone !== timeZone;

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (busy) return;
    if (!check.ok || startsAt === null || endsAt === null) {
      setAttempted(true);
      return;
    }
    setFailure(null);
    setBusy(true);
    try {
      const row = await source.createOverride(scheduleId, { userId, startsAt, endsAt }, action.key());
      action.settle();
      onDone(row, name);
    } catch (error) {
      action.settle(error);
      if (!isAbort(error)) {
        if (mayHaveBeenApplied(error)) onStale();
        if (mounted.current) setFailure(failureKey(error));
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={t('overrideTitle')}
      actions={
        <>
          <Button variant="ghost" onClick={onClose}>{t('cancel')}</Button>
          <Button variant="primary" type="submit" form={formId} loading={busy}>{t('save')}</Button>
        </>
      }
    >
      <form id={formId} className="oncall-form" onSubmit={(e) => { void submit(e); }} noValidate>
        <p className="oncall-quiet">{t('overrideIntro')}</p>
        {failure !== null && <Banner tone="problem" announce="assertive" title={t(failure)} />}
        <Field label={t('fieldPerson')} required error={attempted && problem === 'person' ? t('problem_person') : undefined}>
          {(c) => (
            // no person is preselected: Enter on an untouched form must not hand the shift to somebody
            <Select {...c} value={userId} disabled={busy} onChange={(e) => { setUserId(e.target.value); }}>
              <option value="">{t('personPlaceholder')}</option>
              {people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </Select>
          )}
        </Field>
        <div className="oncall-form-row">
          <Field label={t('fieldFromDate')}>{(c) => <Input {...c} type="date" value={from.date} disabled={busy} onChange={(e) => { setFrom({ ...from, date: e.target.value }); }} />}</Field>
          <Field label={t('fieldFromTime')}>{(c) => <Input {...c} type="time" value={from.time} disabled={busy} onChange={(e) => { setFrom({ ...from, time: e.target.value }); }} />}</Field>
        </div>
        <div className="oncall-form-row">
          <Field label={t('fieldToDate')}>{(c) => <Input {...c} type="date" value={to.date} disabled={busy} onChange={(e) => { setTo({ ...to, date: e.target.value }); }} />}</Field>
          <Field label={t('fieldToTime')}>{(c) => <Input {...c} type="time" value={to.time} disabled={busy} onChange={(e) => { setTo({ ...to, time: e.target.value }); }} />}</Field>
        </div>
        <p className="oncall-quiet">{t('hintZone', { zone: timeZone })}</p>
        {startsAt !== null && endsAt !== null && !rangeBad && (
          <div className="oncall-quiet" data-testid="override-summary">
            <p>{t('summary', { from: formatInstant(locale, timeZone, startsAt), to: formatInstant(locale, timeZone, endsAt), zone: timeZone })}</p>
            {mine && <p>{t('summaryMine', { zone: viewerZone, from: formatInstant(locale, viewerZone, startsAt), to: formatInstant(locale, viewerZone, endsAt) })}</p>}
          </div>
        )}
        {shiftNotes.map((n) => <p key={n.entered} className="oncall-quiet">{t('clockShifted', n)}</p>)}
        {!complete && <p className="oncall-quiet">{t('caveatHttp')}</p>}
        {complete && check.ok && check.replaces > 0 && <p className="oncall-quiet">{t('replaces', { count: check.replaces })}</p>}
        {shown && problem !== null && <p role="alert" className="oncall-problem">{t(PROBLEM_KEYS[problem])}</p>}
      </form>
    </Dialog>
  );
}
