import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Dialog, DialogText } from '@dozor/ui/dialog';
import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { Select } from '@dozor/ui/select';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { isAbort, isApiError, useActionKey } from '../../app/public';
import { nameError, useValueDraft, type MessageKey } from './draft';
import { messages } from './messages';
import { TYPE_OPTIONS, typeLabelKey } from './present';
import type { SecretRow, SecretsSource } from './source';
import { NO_MANAGER, ValueFields, type ValueErrors } from './ValueFields';

export interface EnvOption {
  readonly id: string;
  readonly name: string;
}

/** What to say about a failed call. Never `error.message`: a server (or a proxy) may echo the request, and the request holds the value. */
function failureKey(error: unknown, fallback: MessageKey): MessageKey {
  if (isApiError(error)) {
    if (error.code === 'conflict') return 'failName';
    if (error.code === 'forbidden') return 'failForbidden';
    if (error.code === 'validation_failed') return 'failValidation';
  }
  return mayHaveBeenApplied(error) ? 'failMaybe' : fallback;
}

/** The call may have reached the server although no answer came (timeout, 5xx, an unreadable 2xx): "not saved" would be a guess. */
export function mayHaveBeenApplied(error: unknown): boolean {
  if (isApiError(error)) return error.mayHaveBeenApplied || error.status >= 500 || error.status === 408 || error.code === 'invalid_response';
  if (typeof error !== 'object' || error === null) return false;
  return ('mayHaveBeenApplied' in error && error.mayHaveBeenApplied === true) || ('name' in error && error.name === 'TimeoutError');
}

function useMounted(): { current: boolean } {
  const ref = useRef(true);
  useEffect(() => {
    ref.current = true;
    return () => { ref.current = false; };
  }, []);
  return ref;
}

const DEFAULT_ENV = '';
const toEnvId = (choice: string): string | null => (choice === DEFAULT_ENV ? null : choice);

function EnvSelect({ envs, value, onChange, disabled }: { envs: readonly EnvOption[]; value: string; onChange: (v: string) => void; disabled: boolean }) {
  const t = messages.useT();
  return (
    <Field label={t('fieldEnv')}>
      {(c) => (
        <Select {...c} disabled={disabled} value={value} onChange={(e) => { onChange(e.target.value); }}>
          <option value={DEFAULT_ENV}>{t('envAll')}</option>
          {envs.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
        </Select>
      )}
    </Field>
  );
}

interface FormProps {
  readonly onClose: () => void;
  /** The outcome of a call is unknown: the list must be read again. */
  readonly onStale: () => void;
}

export function CreateDialog({ source, envs, onClose, onDone, onStale }: FormProps & { source: SecretsSource; envs: readonly EnvOption[]; onDone: (row: SecretRow) => void }) {
  const t = messages.useT();
  const formId = useId();
  const mounted = useMounted();
  const action = useActionKey();
  const [name, setName] = useState('');
  const [type, setType] = useState<string>('password');
  const [env, setEnv] = useState(DEFAULT_ENV);
  const draft = useValueDraft(type);
  const [errors, setErrors] = useState<ValueErrors & { name?: MessageKey | undefined }>({});
  const [failure, setFailure] = useState<MessageKey | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (busy) return;
    const trimmed = name.trim();
    const nameProblem = nameError(trimmed);
    const composed = draft.compose();
    if (nameProblem !== undefined || !composed.ok) {
      setErrors({ name: nameProblem, ...(composed.ok ? {} : { user: composed.user, secret: composed.secret }) });
      return;
    }
    setErrors({});
    setFailure(null);
    setBusy(true);
    // the value leaves the state of the screen now; from here on it lives only in this call
    draft.clear();
    try {
      const row = await source.create({ name: trimmed, type, values: [{ envId: toEnvId(env), value: composed.value }] }, action.key());
      action.settle();
      onDone(row);
    } catch (error) {
      action.settle(error);
      if (!isAbort(error)) {
        if (mayHaveBeenApplied(error)) onStale();
        if (mounted.current) setFailure(failureKey(error, 'failGeneric'));
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={t('createTitle')}
      actions={
        <>
          <Button variant="ghost" onClick={onClose}>{t('cancel')}</Button>
          <Button variant="primary" type="submit" form={formId} loading={busy}>{t('save')}</Button>
        </>
      }
    >
      <form id={formId} className="secrets-form" onSubmit={(e) => { void submit(e); }} autoComplete="off" noValidate>
        {failure !== null && <Banner tone="problem" announce="assertive" title={t(failure)} />}
        <Field label={t('fieldName')} hint={t('hintName')} error={errors.name === undefined ? undefined : t(errors.name)} required>
          {(c) => <Input {...c} className="secrets-mono" autoComplete="off" autoCapitalize="off" spellCheck={false} name="sv-label" {...NO_MANAGER} value={name} disabled={busy} onChange={(e) => { setName(e.target.value); }} />}
        </Field>
        <Field label={t('fieldType')}>
          {(c) => (
            <Select {...c} disabled={busy} value={type} onChange={(e) => { setType(e.target.value); draft.clear(); setErrors({}); }}>
              {TYPE_OPTIONS.map((o) => <option key={o} value={o}>{t(typeLabelKey(o))}</option>)}
            </Select>
          )}
        </Field>
        <EnvSelect envs={envs} value={env} onChange={setEnv} disabled={busy} />
        <ValueFields type={type} draft={draft} errors={errors} label="fieldValue" disabled={busy} />
      </form>
    </Dialog>
  );
}

const PICK_DEFAULT = '__default__';
const PICK_ALL = '__all__';
const PICK_NONE = '__none__';
const PICK_UNKNOWN = '__unknown__';

export function RotateDialog({ source, secret, envs, onClose, onDone, onStale }: FormProps & { source: SecretsSource; secret: SecretRow; envs: readonly EnvOption[]; onDone: (notice: string) => void }) {
  const t = messages.useT();
  const formId = useId();
  const mounted = useMounted();
  const draft = useValueDraft(secret.type);
  const valued = secret.valueEnvIds;
  // several values: nothing is preselected, a wrong default would leave the old value alive in the other environments
  const multi = valued.length > 1;
  const envName = (id: string | null): string => (id === null ? t('envAll') : (envs.find((e) => e.id === id)?.name ?? id));
  const known = (id: string | null): boolean => id === null || envs.some((e) => e.id === id);
  const unknownIds = valued.filter((id): id is string => id !== null && !known(id));
  const single = valued[0];
  const [pick, setPick] = useState(multi ? PICK_NONE : single === undefined || single === null ? PICK_DEFAULT : known(single) ? single : PICK_UNKNOWN);
  const [errors, setErrors] = useState<ValueErrors>({});
  const [chooseError, setChooseError] = useState(false);
  const [failure, setFailure] = useState<MessageKey | null>(null);
  const [busy, setBusy] = useState(false);
  // only environments that HAVE a value; with none yet, every environment may get its first one
  const choices: readonly { id: string; label: string }[] =
    valued.length === 0
      ? [{ id: PICK_DEFAULT, label: t('envAll') }, ...envs.map((e) => ({ id: e.id, label: e.name }))]
      : [
          ...valued.flatMap((v) => (v === null ? [{ id: PICK_DEFAULT, label: t('envAll') }] : known(v) ? [{ id: v, label: envName(v) }] : [])),
          // values in environments this member cannot see: named as a group, never left out (the select must not be empty)
          ...(unknownIds.length > 0 ? [{ id: PICK_UNKNOWN, label: t('envUnknown', { count: unknownIds.length }) }] : []),
        ];

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (busy) return;
    const composed = draft.compose();
    if (pick === PICK_NONE) setChooseError(true);
    if (!composed.ok || pick === PICK_NONE) {
      setErrors(composed.ok ? {} : { user: composed.user, secret: composed.secret });
      return;
    }
    setErrors({});
    setChooseError(false);
    setFailure(null);
    setBusy(true);
    draft.clear();
    const targets: readonly (string | null)[] = pick === PICK_ALL ? valued : pick === PICK_UNKNOWN ? unknownIds : [pick === PICK_DEFAULT ? null : pick];
    const writes = targets.map((envId) => ({ envId, value: composed.value }));
    const notice = pick === PICK_ALL ? t('rotatedAll', { name: secret.name, count: targets.length }) : pick === PICK_UNKNOWN ? t('rotated', { name: secret.name, where: t('envUnknown', { count: targets.length }) }) : t('rotated', { name: secret.name, where: envName(targets[0] ?? null) });
    try {
      await source.replaceValues(secret.id, writes);
      onDone(notice);
    } catch (error) {
      if (!isAbort(error)) {
        if (mayHaveBeenApplied(error)) onStale();
        if (mounted.current) setFailure(failureKey(error, 'failGeneric'));
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={t('rotateTitle', { name: secret.name })}
      actions={
        <>
          <Button variant="ghost" onClick={onClose}>{t('cancel')}</Button>
          <Button variant="primary" type="submit" form={formId} loading={busy}>{t('save')}</Button>
        </>
      }
    >
      <form id={formId} className="secrets-form" onSubmit={(e) => { void submit(e); }} autoComplete="off" noValidate>
        <DialogText>{t('rotateText')}</DialogText>
        <p className="secrets-current">
          <span>{t('currentMask')}</span>
          <span className="secrets-mask" role="img" aria-label={t('maskLabel')}>••••••••</span>
        </p>
        {failure !== null && <Banner tone="problem" announce="assertive" title={t(failure)} />}
        <Field label={t('fieldEnv')} hint={multi ? t('rotateEnvHint') : undefined} error={chooseError && pick === PICK_NONE ? t('errorChoose') : undefined} required={multi}>
          {(c) => (
            <Select {...c} disabled={busy} value={pick} onChange={(e) => { setPick(e.target.value); setChooseError(false); }}>
              {multi && <option value={PICK_NONE} disabled>{t('rotateChoose')}</option>}
              {multi && <option value={PICK_ALL}>{t('rotateAll', { count: valued.length })}</option>}
              {choices.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
            </Select>
          )}
        </Field>
        <ValueFields type={secret.type} draft={draft} errors={errors} label="fieldValueNew" disabled={busy} />
      </form>
    </Dialog>
  );
}

export function DeleteDialog({ source, secret, onClose, onDone, onStale }: FormProps & { source: SecretsSource; secret: SecretRow; onDone: () => void }) {
  const t = messages.useT();
  const mounted = useMounted();
  const cancel = useRef<HTMLButtonElement>(null);
  const [failed, setFailed] = useState<MessageKey | null>(null);
  const [busy, setBusy] = useState(false);
  const used = secret.usedBy.length;

  const confirm = async (): Promise<void> => {
    if (busy) return;
    setFailed(null);
    setBusy(true);
    try {
      await source.remove(secret.id);
      onDone();
    } catch (error) {
      if (!isAbort(error)) {
        const maybe = mayHaveBeenApplied(error);
        if (maybe) onStale();
        if (mounted.current) setFailed(maybe ? 'failMaybeRemove' : 'failRemove');
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  return (
    <Dialog
      open
      role="alertdialog"
      onClose={onClose}
      initialFocus={cancel}
      title={t('removeTitle', { name: secret.name })}
      actions={
        <>
          <Button ref={cancel} variant="ghost" onClick={onClose}>{t('cancel')}</Button>
          <Button variant="primary" loading={busy} onClick={() => { void confirm(); }}>{t('removeConfirm')}</Button>
        </>
      }
    >
      <div className="secrets-form">
        <DialogText>{t('removeText')}</DialogText>
        {used > 0 && <Banner tone="problem" title={t('removeUsed', { count: used })} />}
        {failed !== null && <Banner tone="problem" announce="assertive" title={t(failed)} />}
      </div>
    </Dialog>
  );
}
