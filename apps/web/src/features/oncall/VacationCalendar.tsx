import { DAY, localToUtc } from '@dozor/core/oncall';
import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Dialog } from '@dozor/ui/dialog';
import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { Select } from '@dozor/ui/select';
import { Airplane } from '@phosphor-icons/react/dist/ssr/Airplane';
import { CaretLeft } from '@phosphor-icons/react/dist/ssr/CaretLeft';
import { CaretRight } from '@phosphor-icons/react/dist/ssr/CaretRight';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useRef, useState, type FormEvent } from 'react';
import { isApiError, queryKey, useActionKey, useI18n } from '../../app/public';
import { failureKey, mayHaveBeenApplied } from './OverrideDialog';
import { messages, type MessageKey } from './messages';
import { localDay, zonedInstant, zonedParts } from './model';
import type { CalendarEntry, OnCallSource, PersonRow } from './source';

interface Props {
  readonly orgId: string;
  readonly source: OnCallSource;
  readonly people: readonly PersonRow[];
  readonly zone: string;
  readonly today: number;
  readonly canEdit: boolean;
}

type Selection = { kind: 'add' } | { kind: 'edit' | 'remove'; entry: CalendarEntry };

// The last day belongs to the vacation. Midnight tomorrow can be 23 or 25 hours away.
export function fullDays(first: string, last: string, zone: string) {
  const startsAt = zonedInstant(first, '00:00', zone);
  const endDay = zonedInstant(last, '00:00', zone);
  if (startsAt === null || endDay === null || startsAt < 0 || startsAt > endDay ||
    zonedParts(startsAt, zone).date !== first || zonedParts(endDay, zone).date !== last) return null;
  const endsAt = localToUtc(localDay(endDay, zone) + 1, 0, zone);
  return endsAt > startsAt && endsAt - startsAt <= 731 * DAY && endsAt < Date.UTC(10000, 0, 1) ? { startsAt, endsAt } : null;
}

function firstOfMonth(value: number, zone: string, offset = 0) {
  const day = new Date(localDay(value, zone) * DAY);
  return localToUtc(Date.UTC(day.getUTCFullYear(), day.getUTCMonth() + offset, 1) / DAY, 0, zone);
}

/**
 * What the form says about a refused save. The key of the action met another request (a first attempt still running, or one with
 * another body): something may be stored already, as after a 5xx. Only a plain 409 is the overlap.
 */
export function calendarFailure(error: unknown): MessageKey {
  if (mayHaveBeenApplied(error)) return 'calendarRefresh';
  if (!isApiError(error)) return failureKey(error);
  if (error.code === 'idempotency_in_progress' || error.code === 'idempotency_conflict') return 'calendarRefresh';
  if (error.status === 409) return 'calendarOverlap';
  if (error.status === 404) return 'calendarGone';
  return failureKey(error);
}

function wholeDays(item: CalendarEntry, zone: string) {
  return [item.startsAt, item.endsAt].every((ms) => localToUtc(localDay(ms, zone), 0, zone) === ms);
}

export function VacationCalendar(props: Props) {
  const t = messages.useT();
  const [open, setOpen] = useState(false);
  return <>
    <Button variant="ghost" icon={<Airplane size={16} aria-hidden="true" />} onClick={() => { setOpen(true); }}>{t('calendar')}</Button>
    {open && <CalendarDialog {...props} close={() => { setOpen(false); }} />}
  </>;
}

function CalendarDialog({ orgId, source, people, today, zone, canEdit, close }: Props & { close: () => void }) {
  const t = messages.useT();
  const { locale } = useI18n();
  const client = useQueryClient();
  const [month, setMonth] = useState(() => firstOfMonth(today, zone));
  const until = firstOfMonth(month, zone, 1);
  const scope = { orgId, envId: null };
  const entries = useQuery({
    queryKey: queryKey(scope, 'oncall', 'calendar', String(month), String(until)),
    queryFn: ({ signal }) => source.calendar(month, until, signal),
    retry: false,
  });
  const [selected, setSelected] = useState<Selection | null>(null);
  const [notice, setNotice] = useState<MessageKey | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<MessageKey | null>(null);
  const [person, setPerson] = useState('');
  const [first, setFirst] = useState('');
  const [last, setLast] = useState('');
  const lock = useRef(false);
  // The body the current key of "add" was sent with. The key outlives "back to list": after an unknown outcome the same input is the
  // same action and replays the first attempt; another input is a new action and gets a new key (never idempotency_conflict).
  const sent = useRef<string | null>(null);
  const action = useActionKey();
  const formId = useId();
  const entry = selected && selected.kind !== 'add' ? selected.entry : undefined;
  const employee = (id: string) => people.find((p) => p.id === id)?.name ?? t('unknownPerson');
  const label = (item: CalendarEntry) => {
    const whole = wholeDays(item, zone);
    const fmt = new Intl.DateTimeFormat(locale, { timeZone: zone, dateStyle: 'medium', ...(whole ? {} : { timeStyle: 'short' as const }) });
    return fmt.formatRange(item.startsAt, whole ? item.endsAt - 1 : item.endsAt);
  };
  function choose(choice: Selection | null) {
    if (lock.current) return;
    const item = choice && choice.kind !== 'add' ? choice.entry : undefined;
    const start = item?.startsAt ?? (today >= month && today < until ? today : month);
    setFirst(zonedParts(start, zone).date);
    setLast(zonedParts(item ? item.endsAt - 1 : start, zone).date);
    setPerson(item?.userId ?? '');
    setFailure(null);
    setNotice(null);
    setSelected(choice);
  }
  function addKey(row: { userId: string; startsAt: number; endsAt: number }) {
    const body = JSON.stringify([row.userId, row.startsAt, row.endsAt]);
    if (sent.current !== body) action.settle();
    sent.current = body;
    return action.key();
  }
  async function save(e: FormEvent) {
    e.preventDefault();
    if (!selected || !canEdit || lock.current) return;
    const deleting = selected.kind === 'remove';
    const dates = fullDays(first, last, zone);
    if (!deleting && !people.some((p) => p.id === person)) { setFailure('problem_person'); return; }
    if (!deleting && !dates) { setFailure('calendarRange'); return; }
    lock.current = true;
    setBusy(true);
    setFailure(null);
    try {
      if (selected.kind === 'remove') {
        await source.removeVacation(selected.entry.id);
      } else if (dates) {
        const unchanged = entry && first === zonedParts(entry.startsAt, zone).date && last === zonedParts(entry.endsAt - 1, zone).date;
        const row = { userId: person, startsAt: unchanged ? entry.startsAt : dates.startsAt, endsAt: unchanged ? entry.endsAt : dates.endsAt };
        const saved = selected.kind === 'edit' ? await source.updateVacation(selected.entry.id, row) : await source.addVacation(row, addKey(row));
        setMonth(firstOfMonth(saved.startsAt, zone));
      }
      if (selected.kind === 'add') action.settle();
      setSelected(null);
      setNotice(deleting ? 'calendarDeleted' : 'calendarSaved');
    } catch (error) {
      // only "add" holds a key: PATCH and DELETE are not idempotent by key, their failures do not touch it
      if (selected.kind === 'add') action.settle(error);
      setFailure(calendarFailure(error));
    } finally {
      void client.invalidateQueries({ queryKey: queryKey(scope, 'oncall') });
      void client.invalidateQueries({ queryKey: queryKey(scope, 'schedules') });
      setBusy(false);
      lock.current = false;
    }
  }
  const editing = selected !== null && canEdit;
  const removing = selected?.kind === 'remove';
  const date = new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric', timeZone: zone });
  return (
    <Dialog open title={t(!editing ? 'calendarTitle' : removing ? 'calendarRemove' : entry ? 'calendarEdit' : 'calendarAdd')}
      onClose={() => { if (!lock.current) close(); }}
      actions={editing ? <>
        <Button variant="ghost" disabled={busy} onClick={() => { choose(null); }}>{t('calendarBack')}</Button>
        <Button variant="primary" type="submit" form={formId} loading={busy}>{t(removing ? 'calendarRemove' : 'calendarSave')}</Button>
      </> : <>
        <Button variant="ghost" onClick={close}>{t('calendarClose')}</Button>
        {canEdit && <Button variant="primary" disabled={!entries.isSuccess || people.length === 0} onClick={() => { choose({ kind: 'add' }); }}>{t('calendarAdd')}</Button>}
      </>}>
      {/* mounted for the whole dialog: a region inserted together with its text is not announced by every screen reader */}
      <span role="status" className="oncall-calendar-status">{notice && t(notice)}</span>
      {editing ? <form id={formId} className="oncall-form" noValidate onSubmit={(e) => { void save(e); }}>
        {failure && <Banner tone="problem" announce="assertive" title={t(failure)} />}
        {removing && entry ? <p>{t('calendarConfirm', { name: employee(entry.userId), period: label(entry) })}</p> : <>
          <p className="oncall-quiet">{t('calendarZone', { zone })}</p>
          {entry && !wholeDays(entry, zone) && <p>{t('calendarTime')}</p>}
          <Field label={t('calendarPerson')} required>{(c) => <Select {...c} disabled={busy} value={person} onChange={(e) => { setPerson(e.target.value); }}>
            <option value="">{t('personPlaceholder')}</option>
            {people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </Select>}</Field>
          <div className="oncall-form-row oncall-calendar-dates">
            <Field label={t('calendarStart')} required>{(c) => <Input {...c} disabled={busy} type="date" value={first} onChange={(e) => { setFirst(e.target.value); }} />}</Field>
            <Field label={t('calendarEnd')} required>{(c) => <Input {...c} disabled={busy} type="date" value={last} onChange={(e) => { setLast(e.target.value); }} />}</Field>
          </div>
        </>}
      </form> : <div className="oncall-form">
        <p className="oncall-quiet">{t('calendarHelp', { zone })}</p>
        <div className="oncall-bar">
          <Button variant="ghost" icon={<CaretLeft size={16} aria-hidden="true" />} aria-label={t('calendarPrevious')} disabled={month <= 0} onClick={() => { setMonth(firstOfMonth(month, zone, -1)); }} />
          <strong aria-live="polite">{date.format(month)}</strong>
          <Button variant="ghost" icon={<CaretRight size={16} aria-hidden="true" />} aria-label={t('calendarNext')} onClick={() => { setMonth(until); }} />
        </div>
        {entries.isError ? <Banner tone="problem" title={t('vacationsFailed')} action={<Button variant="ghost" onClick={() => { void entries.refetch(); }}>{t('vacationsRetry')}</Button>} />
          : entries.data === undefined ? <span role="status">{t('vacationsLoading')}</span>
          : entries.data.length === 0 ? <p>{t('calendarNone')}</p>
          : <ul className="oncall-calendar-list">{entries.data.map((item) => <li key={item.id}>
            <div><strong>{employee(item.userId)}</strong><div>{label(item)}</div></div>
            {canEdit && <div className="oncall-bar">
              <Button variant="ghost" onClick={() => { choose({ kind: 'edit', entry: item }); }}>{t('calendarEdit')}</Button>
              <Button variant="ghost" onClick={() => { choose({ kind: 'remove', entry: item }); }}>{t('calendarRemove')}</Button>
            </div>}
          </li>)}</ul>}
      </div>}
    </Dialog>
  );
}
