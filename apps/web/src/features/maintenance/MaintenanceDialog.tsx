import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Checkbox } from '@dozor/ui/checkbox';
import { Dialog } from '@dozor/ui/dialog';
import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { Textarea } from '@dozor/ui/textarea';
import { Info } from '@phosphor-icons/react/dist/ssr/Info';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { isAbort, isApiError, queryKey, useActionKey, useSession } from '../../app/public';
import { mayHaveBeenApplied, retryOnce } from '../slo/shared';
import { messages, type MessageKey } from './messages';
import { presetLeftNothing, presetWall, type MaintenancePreset, type PresetCut, type PresetWall } from './preset';
import { REPEAT_WEEKLY, type MaintenanceSource, type WindowInput, type WindowRow } from './source';
import { instantToWall, wallToInstant } from './time';

interface Errors {
  title?: MessageKey;
  date?: MessageKey;
  from?: MessageKey;
  to?: MessageKey;
  services?: MessageKey;
  message?: MessageKey;
}

function failureKey(error: unknown): MessageKey {
  if (isApiError(error)) {
    if (error.code === 'forbidden') return 'failForbidden';
    if (error.code === 'validation_failed') return 'failValidation';
  }
  return mayHaveBeenApplied(error) ? 'failMaybe' : 'failGeneric';
}

/** The notice of a cut preset window: shortened, or nothing left of it (T-457: «сокращено» would not be true then). */
function cutNotice(cut: NonNullable<PresetCut>, nothingLeft: boolean): MessageKey {
  if (cut === 'day') return nothingLeft ? 'presetNoneDay' : 'presetCutDay';
  return nothingLeft ? 'presetNoneClock' : 'presetCutClock';
}

/**
 * The form of X4. Date and times are in the time zone of the company. An unknown outcome keeps the idempotency key (a retry is the same action).
 * `preset` (a link from the ⌘K palette) fills the window from now and ticks the service once it is in the list; the member still saves.
 * `onDone` gets `shown`: false when this form was unmounted while its save was in flight (another form may be open by then).
 */
export function MaintenanceDialog({ source, now, onClose, onDone, onStale, preset = null }: { source: MaintenanceSource; now: () => number; onClose: () => void; onDone: (row: WindowRow, shown: boolean) => void; onStale: () => void; preset?: MaintenancePreset | null }) {
  const t = messages.useT();
  const formId = useId();
  const action = useActionKey();
  const { company } = useSession();
  const zone = company?.timezone ?? 'UTC';
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const services = useQuery({ queryKey: queryKey({ orgId: company?.id ?? '', envId: null }, 'maintenance', 'services'), queryFn: ({ signal }) => source.services(signal), retry: retryOnce });

  // seeded once: the page keys the dialog on its preset, so a new preset is a new form
  const [initial] = useState((): PresetWall => (preset === null ? { date: instantToWall(now() + 24 * 3_600_000, zone).date, from: '02:00', to: '02:30', cut: null } : presetWall(now(), preset.hours, zone)));
  const [title, setTitle] = useState('');
  const [date, setDate] = useState(initial.date);
  const [from, setFrom] = useState(initial.from);
  const [to, setTo] = useState(initial.to);
  const [picked, setPicked] = useState<readonly string[]>([]);
  // the preset service is ticked once, and only if the member's own list has it (a foreign or unknown id ticks nothing)
  const presetApplied = useRef(false);
  useEffect(() => {
    if (preset === null || presetApplied.current || !services.isSuccess) return;
    presetApplied.current = true;
    if (services.data.some((s) => s.id === preset.serviceId)) setPicked([preset.serviceId]);
  }, [preset, services.isSuccess, services.data]);
  const [message, setMessage] = useState('');
  const [mute, setMute] = useState(true);
  const [weekly, setWeekly] = useState(false);
  const [errors, setErrors] = useState<Errors>({});
  const [failure, setFailure] = useState<MessageKey | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (busy) return;
    const trimmed = title.trim();
    const next: Errors = {};
    if (trimmed === '' || trimmed.length > 200) next.title = 'errorTitleField';
    if (date === '') next.date = 'errorDate';
    if (from === '') next.from = 'errorTime';
    if (to === '') next.to = 'errorTime';
    if (picked.length === 0) next.services = 'errorServices';
    if (message.length > 4000) next.message = 'errorMessage';
    let start: number | null = null;
    let end: number | null = null;
    if (next.date === undefined && next.from === undefined) {
      start = wallToInstant(date, from, zone);
      if (start === null) next.from = 'errorNoTime';
    }
    if (next.date === undefined && next.to === undefined) {
      end = wallToInstant(date, to, zone);
      if (end === null) next.to = 'errorNoTime';
    }
    if (start !== null && end !== null) {
      if (end <= start) next.to = 'errorEnd';
      else if (end <= now()) next.date = 'errorPast';
    }
    setErrors(next);
    if (Object.keys(next).length > 0 || start === null || end === null) return;
    const input: WindowInput = { title: trimmed, startsAtMs: start, endsAtMs: end, serviceIds: picked, message: message.trim(), suppressAlerts: mute, repeat: weekly ? REPEAT_WEEKLY : null };
    setFailure(null);
    setBusy(true);
    try {
      const row = await source.create(input, action.key());
      action.settle();
      // T-457: this form may be gone by now (cancelled, or replaced by a new preset): the save is still reported, but it is not the
      // form on screen that it closes
      onDone(row, mounted.current);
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

  const err = (key: MessageKey | undefined): string | undefined => (key === undefined ? undefined : t(key));
  const toggle = (id: string): void => { setPicked((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id])); };

  return (
    <Dialog
      open
      onClose={onClose}
      title={t('dialogTitle')}
      className="mw-dialog"
      actions={
        <>
          <Button variant="ghost" onClick={onClose}>{t('cancel')}</Button>
          <Button variant="primary" type="submit" form={formId} loading={busy}>{t('save')}</Button>
        </>
      }
    >
      <form id={formId} className="dv-form" onSubmit={(e) => { void submit(e); }} noValidate>
        {failure !== null && <Banner tone="problem" announce="assertive" title={t(failure)} />}
        {initial.cut !== null && <Banner title={t(cutNotice(initial.cut, presetLeftNothing(initial)))} />}
        <Field label={t('fieldTitle')} error={err(errors.title)} required>
          {(c) => <Input {...c} value={title} maxLength={200} disabled={busy} onChange={(e) => { setTitle(e.target.value); }} />}
        </Field>
        <div className="mw-when">
          <Field label={t('fieldDate')} error={err(errors.date)} required>
            {(c) => <Input {...c} type="date" value={date} disabled={busy} onChange={(e) => { setDate(e.target.value); }} />}
          </Field>
          <Field label={t('fieldFrom')} error={err(errors.from)} required>
            {(c) => <Input {...c} type="time" value={from} disabled={busy} onChange={(e) => { setFrom(e.target.value); }} />}
          </Field>
          <Field label={t('fieldTo')} error={err(errors.to)} required>
            {(c) => <Input {...c} type="time" value={to} disabled={busy} onChange={(e) => { setTo(e.target.value); }} />}
          </Field>
        </div>
        <p className="dv-sub">{t('sameDayNote')}</p>
        <Field label={t('fieldServices')} hint={t('hintServices')} error={err(errors.services)} required>
          {(c) => (
            <div role="group" aria-labelledby={c['aria-labelledby']} aria-describedby={c['aria-describedby']} className="mw-services">
              {services.isPending && <p className="dv-quiet" role="status">{t('servicesLoading')}</p>}
              {services.isError && <p className="dv-quiet" role="alert">{t('servicesError')}</p>}
              {services.isSuccess && services.data.length === 0 && <p className="dv-quiet">{t('servicesEmpty')}</p>}
              {(services.data ?? []).map((s) => (
                <Checkbox key={s.id} label={s.name} checked={picked.includes(s.id)} disabled={busy} onChange={() => { toggle(s.id); }} />
              ))}
            </div>
          )}
        </Field>
        <Field label={t('fieldMessage')} error={err(errors.message)}>
          {(c) => <Textarea {...c} value={message} maxLength={4000} disabled={busy} onChange={(e) => { setMessage(e.target.value); }} />}
        </Field>
        <div className="mw-options">
          <Checkbox label={t('optMute')} checked={mute} disabled={busy} onChange={(e) => { setMute(e.target.checked); }} />
          <Checkbox label={t('optRepeat')} checked={weekly} disabled={busy} onChange={(e) => { setWeekly(e.target.checked); }} />
          <p className="mw-info"><Info size={16} aria-hidden="true" />{t('infoStatus')}</p>
        </div>
      </form>
    </Dialog>
  );
}
