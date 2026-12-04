import { MAX_LATENCY_THRESHOLD_MS } from '@dozor/contracts/slo';
import { parseTargetMilli } from '@dozor/core/slo';
import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Checkbox } from '@dozor/ui/checkbox';
import { Dialog } from '@dozor/ui/dialog';
import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { Segmented } from '@dozor/ui/segmented';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { isAbort, isApiError, queryKey, useActionKey, useFormat, useSession } from '../../app/public';
import { messages, type MessageKey } from './messages';
import { mayHaveBeenApplied, retryOnce } from './shared';
import type { SliKind, SloInput, SloRow, SloSource } from './source';

interface Errors {
  name?: MessageKey;
  checks?: MessageKey;
  threshold?: MessageKey;
  target?: MessageKey;
  window?: MessageKey;
}

/** A target text ("99,5", "99.95") to a percent with at most 3 decimals in (0, 100); core refuses 100. */
export function parseTarget(text: string): number | null {
  const plain = text.trim().replace(',', '.');
  if (!/^\d{1,2}(\.\d{1,3})?$/.test(plain)) return null;
  try {
    const milli = parseTargetMilli(plain);
    return milli > 0 ? milli / 1000 : null;
  } catch {
    return null;
  }
}

function wholeIn(text: string, min: number, max: number): number | null {
  if (!/^\d{1,6}$/.test(text.trim())) return null;
  const n = Number(text);
  return n >= min && n <= max ? n : null;
}

function failureKey(error: unknown): MessageKey {
  if (isApiError(error)) {
    if (error.code === 'conflict') return 'failConflict';
    if (error.code === 'forbidden') return 'failForbidden';
    if (error.code === 'validation_failed') return 'failValidation';
  }
  return mayHaveBeenApplied(error) ? 'failMaybe' : 'failGeneric';
}

/** Create or edit an SLO. The services of the SLO are those of the chosen checks. Unknown outcome: "may already be saved", the key is kept. */
export function SloDialog({ source, existing = null, onClose, onDone, onStale }: { source: SloSource; existing?: SloRow | null; onClose: () => void; onDone: (name: string) => void; onStale: () => void }) {
  const t = messages.useT();
  const format = useFormat();
  const formId = useId();
  const action = useActionKey();
  const { company } = useSession();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const checks = useQuery({ queryKey: queryKey({ orgId: company?.id ?? '', envId: null }, 'slo', 'checks'), queryFn: ({ signal }) => source.checks(signal), retry: retryOnce });

  const [name, setName] = useState(existing?.name ?? '');
  const [kind, setKind] = useState<SliKind>(existing?.sli.kind ?? 'availability');
  const [picked, setPicked] = useState<readonly string[]>(existing?.sli.checkIds ?? []);
  const [threshold, setThreshold] = useState(existing?.sli.thresholdMs === null || existing === null ? '' : String(existing.sli.thresholdMs));
  const [target, setTarget] = useState(existing === null ? '99.9' : format.number(existing.target, { maximumFractionDigits: 3, useGrouping: false }));
  const [windowDays, setWindowDays] = useState(existing === null ? '30' : String(existing.windowDays));
  const [errors, setErrors] = useState<Errors>({});
  const [failure, setFailure] = useState<MessageKey | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (busy) return;
    const trimmed = name.trim();
    const goal = parseTarget(target);
    const days = wholeIn(windowDays, 1, 400);
    const ms = kind === 'latency' ? wholeIn(threshold, 1, MAX_LATENCY_THRESHOLD_MS) : null;
    const next: Errors = {};
    if (trimmed === '' || trimmed.length > 200) next.name = 'errorName';
    if (picked.length === 0) next.checks = 'errorChecks';
    if (kind === 'latency' && ms === null) next.threshold = 'errorThreshold';
    if (goal === null) next.target = 'errorTarget';
    if (days === null) next.window = 'errorWindow';
    setErrors(next);
    if (Object.keys(next).length > 0 || goal === null || days === null) return;
    // the services of the SLO: those of the chosen checks (an unknown check of an existing SLO keeps the services it had)
    const known = new Map((checks.data ?? []).map((c) => [c.id, c.serviceId]));
    const services = new Set<string>();
    for (const id of picked) { const s = known.get(id); if (s !== undefined) services.add(s); }
    if (picked.some((id) => !known.has(id))) for (const s of existing?.serviceIds ?? []) services.add(s);
    const input: SloInput = { name: trimmed, kind, checkIds: picked, serviceIds: [...services], thresholdMs: ms, route: existing?.sli.route ?? null, target: goal, windowDays: days };
    setFailure(null);
    setBusy(true);
    try {
      if (existing === null) await source.create(input, action.key());
      else await source.update(existing.id, input);
      action.settle();
      onDone(trimmed);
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
      title={existing === null ? t('createTitle') : t('editTitle')}
      actions={
        <>
          <Button variant="ghost" onClick={onClose}>{t('cancel')}</Button>
          <Button variant="primary" type="submit" form={formId} loading={busy}>{t('save')}</Button>
        </>
      }
    >
      <form id={formId} className="dv-form" onSubmit={(e) => { void submit(e); }} noValidate>
        {failure !== null && <Banner tone="problem" announce="assertive" title={t(failure)} />}
        <Field label={t('fieldName')} error={err(errors.name)} required>
          {(c) => <Input {...c} value={name} maxLength={200} disabled={busy} onChange={(e) => { setName(e.target.value); }} />}
        </Field>
        <Field label={t('fieldKind')}>
          {(c) => (
            <Segmented
              {...c}
              value={kind}
              onChange={setKind}
              options={[{ value: 'availability', label: t('optAvailability') }, { value: 'latency', label: t('optLatency') }]}
            />
          )}
        </Field>
        <Field label={t('fieldChecks')} hint={t('hintChecks')} error={err(errors.checks)} required>
          {(c) => (
            <div role="group" aria-labelledby={c['aria-labelledby']} aria-describedby={c['aria-describedby']} className="slo-checks">
              {checks.isPending && <p className="dv-quiet" role="status">{t('checksLoading')}</p>}
              {checks.isError && <p className="dv-quiet" role="alert">{t('checksError')}</p>}
              {checks.isSuccess && checks.data.length === 0 && <p className="dv-quiet">{t('checksEmpty')}</p>}
              {(checks.data ?? []).map((ch) => (
                <Checkbox key={ch.id} label={`${ch.serviceName} · ${ch.kind}`} checked={picked.includes(ch.id)} disabled={busy} onChange={() => { toggle(ch.id); }} />
              ))}
            </div>
          )}
        </Field>
        {kind === 'latency' && (
          <Field label={t('fieldThreshold')} hint={t('hintThreshold')} error={err(errors.threshold)} required>
            {(c) => <Input {...c} inputMode="numeric" value={threshold} disabled={busy} onChange={(e) => { setThreshold(e.target.value); }} />}
          </Field>
        )}
        <Field label={t('fieldTarget')} hint={t('hintTarget')} error={err(errors.target)} required>
          {(c) => <Input {...c} inputMode="decimal" value={target} disabled={busy} onChange={(e) => { setTarget(e.target.value); }} />}
        </Field>
        <Field label={t('fieldWindow')} hint={t('hintWindow')} error={err(errors.window)} required>
          {(c) => <Input {...c} inputMode="numeric" value={windowDays} disabled={busy} onChange={(e) => { setWindowDays(e.target.value); }} />}
        </Field>
      </form>
    </Dialog>
  );
}
