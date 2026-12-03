import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Dialog, DialogText } from '@dozor/ui/dialog';
import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { Segmented } from '@dozor/ui/segmented';
import { Select } from '@dozor/ui/select';
import { Textarea } from '@dozor/ui/textarea';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { useId, useState, type FormEvent } from 'react';
import { isAbort, useActionKey } from '../../app/public';
import { createBodyIsValid, noteBodyIsValid, NOTE_MAX, STATUS_MESSAGE_MAX, STATUS_PAGE_STATES, statusPageBodyIsValid, TITLE_MAX, type IncidentRecord, type SeverityValue, type StatusPageState } from './contract';
import { messages } from './messages';
import type { IncidentsSource } from './source';
import { hasForbiddenCharacters, toLf } from './text';
import { useMounted, type Outcome } from './useActions';
import { readServerProblem, type ServerProblem } from './useIncidents';

type Key = Parameters<ReturnType<typeof messages.useT>>[0];

/** The banner for a problem of a write: a refusal, no right, a state that moved on, or an outcome nobody knows ("may already be saved"). */
export function Failure({ problem }: { problem: ServerProblem }) {
  const t = messages.useT();
  const unknown = problem.kind === 'unknown';
  const text: Key = problem.kind === 'forbidden' ? 'failForbidden' : problem.kind === 'stale' ? 'failStale' : problem.kind === 'missing' ? 'failMissing' : unknown ? 'maybeText' : 'failText';
  return (
    <Banner tone="notice" icon={<Warning size={20} />} announce="assertive" title={t(unknown ? 'maybeTitle' : 'failTitle')}>
      {t(text)}
    </Banner>
  );
}

/**
 * One Idempotency-Key per opening of a dialog (the dialog is mounted only while open), kept while the outcome is unknown.
 * An unknown outcome re-reads the incident (`onStale`) and says the change "may already be saved".
 */
function useSubmit(onStale: () => void) {
  const action = useActionKey();
  const mounted = useMounted();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<ServerProblem | null>(null);
  const submit = async (call: (key: string) => Promise<void>, done: () => void): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setProblem(null);
    try {
      await call(action.key());
      action.settle();
      done();
    } catch (error) {
      action.settle(error);
      if (!isAbort(error)) {
        const next = readServerProblem(error);
        if (next.kind !== 'forbidden' && next.kind !== 'other') onStale();
        if (mounted.current) setProblem(next);
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  };
  return { busy, problem, submit };
}

export interface ConfirmDialogProps {
  readonly kind: 'escalate' | 'resolve';
  readonly label: string;
  readonly busy: boolean;
  readonly problem: ServerProblem | null;
  readonly onConfirm: () => void;
  readonly onClose: () => void;
}

/** Escalate and resolve cannot be taken back, and the sticky bar of a phone sits under the thumb: they ask once. */
export function ConfirmDialog({ kind, label, busy, problem, onConfirm, onClose }: ConfirmDialogProps) {
  const t = messages.useT();
  const escalate = kind === 'escalate';
  return (
    <Dialog
      open
      onClose={busy ? () => undefined : onClose}
      role="alertdialog"
      title={t(escalate ? 'confirmEscalateTitle' : 'confirmResolveTitle', { id: label })}
      actions={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>{t('cancel')}</Button>
          <Button variant={escalate ? 'secondary' : 'primary'} loading={busy} onClick={onConfirm}>{t(escalate ? 'confirmEscalateSubmit' : 'confirmResolveSubmit')}</Button>
        </>
      }
    >
      <DialogText>{t(escalate ? 'confirmEscalateText' : 'confirmResolveText')}</DialogText>
      {problem !== null && <Failure problem={problem} />}
    </Dialog>
  );
}

export interface WriteDialogProps {
  readonly source: IncidentsSource;
  readonly incidentId: string;
  readonly label: string;
  readonly onClose: () => void;
  readonly onStale: () => void;
  readonly onDone: () => void;
}

export function NoteDialog({ source, incidentId, label, onClose, onStale, onDone }: WriteDialogProps) {
  const t = messages.useT();
  const formId = useId();
  const { busy, problem, submit } = useSubmit(onStale);
  const [text, setText] = useState('');
  const [error, setError] = useState<Key | null>(null);

  const onSubmit = (event: FormEvent): void => {
    event.preventDefault();
    const value = toLf(text).trim();
    const invalid: Key | null = value === '' ? 'noteRequired' : [...value].length > NOTE_MAX ? 'noteTooLong' : hasForbiddenCharacters(value, true) || !noteBodyIsValid(value) ? 'noteInvalid' : null;
    setError(invalid);
    if (invalid !== null) return;
    void submit((key) => source.note(incidentId, value, key).then(() => undefined), onDone);
  };

  return (
    <Dialog
      open
      onClose={busy ? () => undefined : onClose}
      title={t('noteTitle', { id: label })}
      actions={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>{t('cancel')}</Button>
          <Button variant="primary" type="submit" form={formId} loading={busy}>{t('noteSubmit')}</Button>
        </>
      }
    >
      <form id={formId} className="inc-form" onSubmit={onSubmit} noValidate>
        <Field label={t('noteLabel')} hint={t('noteHint')} error={error === null ? undefined : t(error)} required>
          {(c) => <Textarea {...c} rows={5} value={text} disabled={busy} onChange={(e) => { setText(e.target.value); }} />}
        </Field>
        {problem !== null && <Failure problem={problem} />}
      </form>
    </Dialog>
  );
}

export interface StatusPageDialogProps extends WriteDialogProps {
  /** A text to start from (the summary of N2); the person edits it before anything is published. */
  readonly initialMessage?: string;
}

export function StatusPageDialog({ source, incidentId, label, initialMessage = '', onClose, onStale, onDone }: StatusPageDialogProps) {
  const t = messages.useT();
  const formId = useId();
  const { busy, problem, submit } = useSubmit(onStale);
  const [state, setState] = useState<StatusPageState>('investigating');
  const [message, setMessage] = useState(initialMessage);
  const [error, setError] = useState<Key | null>(null);
  const stateKey = (s: StatusPageState): Key => (s === 'investigating' ? 'stateInvestigating' : s === 'identified' ? 'stateIdentified' : s === 'monitoring' ? 'stateMonitoring' : 'stateResolved');

  const onSubmit = (event: FormEvent): void => {
    event.preventDefault();
    const value = toLf(message).trim();
    const invalid: Key | null = value === '' || hasForbiddenCharacters(value, true) ? 'statusRequired' : [...value].length > STATUS_MESSAGE_MAX || !statusPageBodyIsValid(state, value) ? 'statusTooLong' : null;
    setError(invalid);
    if (invalid !== null) return;
    void submit((key) => source.statusPage(incidentId, state, value, key).then(() => undefined), onDone);
  };

  return (
    <Dialog
      open
      onClose={busy ? () => undefined : onClose}
      title={t('statusTitle')}
      actions={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>{t('cancel')}</Button>
          <Button variant="primary" type="submit" form={formId} loading={busy}>{t('statusSubmit')}</Button>
        </>
      }
    >
      <form id={formId} className="inc-form" onSubmit={onSubmit} noValidate>
        <p className="inc-quiet">{label}</p>
        <Field label={t('statusState')}>
          {(c) => (
            <Select {...c} value={state} disabled={busy} onChange={(e) => { setState(STATUS_PAGE_STATES.find((s) => s === e.target.value) ?? 'investigating'); }}>
              {STATUS_PAGE_STATES.map((s) => <option key={s} value={s}>{t(stateKey(s))}</option>)}
            </Select>
          )}
        </Field>
        <Field label={t('statusMessage')} hint={t('statusHint')} error={error === null ? undefined : t(error)} required>
          {(c) => <Textarea {...c} rows={5} value={message} disabled={busy} onChange={(e) => { setMessage(e.target.value); }} />}
        </Field>
        {problem !== null && <Failure problem={problem} />}
      </form>
    </Dialog>
  );
}

export interface EnvChoice {
  readonly id: string;
  readonly name: string;
}

export interface CreateDialogProps {
  readonly source: IncidentsSource;
  readonly envs: readonly EnvChoice[];
  readonly initialEnvId: string;
  readonly onClose: () => void;
  readonly onStale: () => void;
  readonly onDone: (incident: IncidentRecord) => void;
}

export function CreateDialog({ source, envs, initialEnvId, onClose, onStale, onDone }: CreateDialogProps) {
  const t = messages.useT();
  const formId = useId();
  const { busy, problem, submit } = useSubmit(onStale);
  const [title, setTitle] = useState('');
  const [severity, setSeverity] = useState<SeverityValue>('warning');
  const [env, setEnv] = useState(initialEnvId);
  const [errors, setErrors] = useState<{ title?: Key; env?: Key }>({});

  const onSubmit = (event: FormEvent): void => {
    event.preventDefault();
    const value = toLf(title).trim();
    const body = { env_id: env, service_id: null, severity, title: value };
    const next: { title?: Key; env?: Key } = {};
    if (value === '') next.title = 'titleRequired';
    else if ([...value].length > TITLE_MAX || hasForbiddenCharacters(value, false)) next.title = 'titleInvalid';
    if (!envs.some((e) => e.id === env)) next.env = 'envRequired';
    else if (next.title === undefined && !createBodyIsValid(body)) next.title = 'titleInvalid';
    setErrors(next);
    if (next.title !== undefined || next.env !== undefined) return;
    let created: IncidentRecord | null = null;
    void submit(async (key) => { created = await source.create(body, key); }, () => { if (created !== null) onDone(created); });
  };

  return (
    <Dialog
      open
      onClose={busy ? () => undefined : onClose}
      title={t('createTitle')}
      actions={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>{t('cancel')}</Button>
          <Button variant="primary" type="submit" form={formId} loading={busy}>{t('createSubmit')}</Button>
        </>
      }
    >
      <form id={formId} className="inc-form" onSubmit={onSubmit} noValidate>
        <p className="inc-quiet">{t('createLead')}</p>
        <Field label={t('fieldTitle')} error={errors.title === undefined ? undefined : t(errors.title)} required>
          {(c) => <Input {...c} value={title} maxLength={TITLE_MAX * 2} disabled={busy} onChange={(e) => { setTitle(e.target.value); }} />}
        </Field>
        <Field label={t('fieldSeverity')}>
          {(c) => (
            <Segmented
              {...c}
              value={severity}
              onChange={setSeverity}
              options={[{ value: 'warning', label: t('sevWarning'), disabled: busy }, { value: 'critical', label: t('sevCritical'), disabled: busy }]}
            />
          )}
        </Field>
        <Field label={t('fieldEnv')} error={errors.env === undefined ? undefined : t(errors.env)} required>
          {(c) => (
            <Select {...c} value={env} disabled={busy} onChange={(e) => { setEnv(e.target.value); }}>
              {envs.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
            </Select>
          )}
        </Field>
        {problem !== null && <Failure problem={problem} />}
      </form>
    </Dialog>
  );
}

export type { Outcome };
