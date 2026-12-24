import { useMutation } from '@tanstack/react-query';
import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Dialog } from '@dozor/ui/dialog';
import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { useState, type FormEvent } from 'react';
import { useActionKey } from '../../app/public';
import { cleanName, keyProblem, nameProblem, suggestKey, type Named } from './names';
import { messages } from './messages';
import type { EnvironmentRecord } from './contract';
import type { EnvironmentsSource } from './source';
import { failureText, isVanished, readServerProblem, useRefreshEnvironments, type ServerProblem } from './useEnvironments';

export interface NameDialogProps {
  mode: 'create' | 'rename';
  source: EnvironmentsSource;
  /** Every environment of the company (for the uniqueness check). */
  existing: readonly Named[];
  /** rename: the environment being renamed. */
  target?: Named;
  onClose: () => void;
  onDone: (env: EnvironmentRecord) => void;
}

type NameKey = Parameters<ReturnType<typeof messages.useT>>[0];
const NAME_ERRORS: Record<'required' | 'invalid' | 'taken', NameKey> = { required: 'nameRequired', invalid: 'nameInvalid', taken: 'nameTaken' };
const KEY_ERRORS: Record<'required' | 'invalid' | 'taken', NameKey> = { required: 'keyRequired', invalid: 'keyInvalid', taken: 'keyTaken' };

/** Create an empty environment, or rename one. Mounted only while open, so every opening is a new user action with a new Idempotency-Key. */
export function NameDialog({ mode, source, existing, target, onClose, onDone }: NameDialogProps) {
  const t = messages.useT();
  const refresh = useRefreshEnvironments();
  const action = useActionKey();
  const [name, setName] = useState(target?.name ?? '');
  const [key, setKey] = useState('');
  const [keyTouched, setKeyTouched] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [server, setServer] = useState<ServerProblem | null>(null);

  const nameError = nameProblem(name, existing, target?.id);
  const keyError = mode === 'create' ? keyProblem(key, existing) : null;
  const unchanged = mode === 'rename' && cleanName(name) === target?.name;

  const mutation = useMutation({
    mutationFn: (): Promise<EnvironmentRecord> =>
      mode === 'create' ? source.create({ name: cleanName(name), key: key.trim() }, action.key()) : source.rename(target?.id ?? '', cleanName(name)),
    onSuccess: async (env) => {
      action.settle();
      await refresh();
      onDone(env);
    },
    onError: (error) => {
      action.settle(error);
      const problem = readServerProblem(error);
      setServer(problem);
      // an unknown outcome (the change may be saved) or a renamed environment that is gone (not_found, archived elsewhere): look at the server's list instead of guessing.
      // Not awaited (T-462): an awaited onError keeps the mutation pending, so the dialog would stay locked («Сохраняем…», Cancel disabled) for the whole re-read.
      if (problem.kind === 'unknown' || (mode === 'rename' && isVanished(problem))) void refresh();
    },
  });

  const submit = (e: FormEvent): void => {
    e.preventDefault();
    setSubmitted(true);
    if (mutation.isPending || nameError !== null || keyError !== null || unchanged) return;
    setServer(null);
    mutation.mutate();
  };

  const shownName = submitted || name !== '' ? nameError : null;
  const nameText = server?.kind === 'conflict' && server.field === 'name' ? t('nameTaken') : shownName === null || (!submitted && shownName === 'required') ? null : t(NAME_ERRORS[shownName]);
  const keyText = server?.kind === 'conflict' && server.field === 'key' ? t('keyTaken') : keyError === null || (!submitted && keyError === 'required') ? null : t(KEY_ERRORS[keyError]);
  const failed = server !== null && server.kind !== 'conflict';
  const failure = server === null ? null : failureText(server, t, mode === 'rename');
  const title = mode === 'create' ? t('createTitle') : t('renameTitle');

  return (
    <Dialog
      open
      onClose={() => { if (!mutation.isPending) onClose(); }}
      title={title}
      actions={
        <>
          <Button variant="ghost" onClick={onClose} disabled={mutation.isPending}>{t('cancel')}</Button>
          <Button variant="primary" type="submit" form="env-name-form" loading={mutation.isPending} disabled={unchanged}>
            {mutation.isPending ? t('saving') : mode === 'create' ? t('createSubmit') : t('renameSubmit')}
          </Button>
        </>
      }
    >
      <form id="env-name-form" className="env-form" onSubmit={submit} noValidate>
        {failed && (
          <Banner tone="notice" icon={<Warning size={20} />} title={failure?.title ?? ''} announce="assertive">
            {failure?.text}
          </Banner>
        )}
        <Field label={t('nameLabel')} hint={t('nameHint')} error={nameText} required>
          {(control) => (
            <Input
              {...control}
              value={name}
              maxLength={200}
              autoComplete="off"
              onChange={(e) => {
                setName(e.target.value);
                setServer(null);
                if (mode === 'create' && !keyTouched) setKey(suggestKey(e.target.value));
              }}
            />
          )}
        </Field>
        {mode === 'create' ? (
          <Field label={t('keyLabel')} hint={t('keyHint')} error={keyText} required>
            {(control) => (
              <Input
                {...control}
                value={key}
                maxLength={64}
                autoComplete="off"
                spellCheck={false}
                className="env-mono"
                onChange={(e) => { setKey(e.target.value); setKeyTouched(true); setServer(null); }}
              />
            )}
          </Field>
        ) : (
          <p className="env-quiet">{t('keyFixed')}</p>
        )}
      </form>
    </Dialog>
  );
}
