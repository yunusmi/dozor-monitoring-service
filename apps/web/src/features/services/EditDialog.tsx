import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Dialog } from '@dozor/ui/dialog';
import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { useMutation } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { cleanName, nameProblem, ownerProblem } from './nameRules';
import { messages } from './messages';
import { updateRequestIsValid, type ServiceRecord } from './contract';
import type { ServiceRow, ServicesSource } from './source';
import { isTerraform, useTerraformGuard } from './Terraform';
import { failureText, readServerProblem, useRefreshServices, type ServerProblem } from './useServices';

export interface EditDialogProps {
  source: ServicesSource;
  target: ServiceRow;
  /** Every service the member sees (for the uniqueness check); may be empty while it loads. */
  existing: readonly { id: string; name: string }[];
  onClose: () => void;
  onDone: (service: ServiceRecord) => void;
}

/** Rename a service and change its team. The type never changes. Mounted only while open. */
export function EditDialog({ source, target, existing, onClose, onDone }: EditDialogProps) {
  const t = messages.useT();
  const refresh = useRefreshServices();
  const [name, setName] = useState(target.name);
  const [owner, setOwner] = useState(target.owner_team ?? '');
  const [submitted, setSubmitted] = useState(false);
  const [server, setServer] = useState<ServerProblem | null>(null);

  const nameError = nameProblem(name, existing, target.id);
  const ownerError = ownerProblem(owner);
  const ownerClean = cleanName(owner);
  const unchanged = cleanName(name) === target.name && (ownerClean === '' ? null : ownerClean) === target.owner_team;
  const managed = isTerraform(target.managed_by);
  const terraform = useTerraformGuard(managed);

  const mutation = useMutation({
    mutationFn: (): Promise<ServiceRecord> => source.update(target.id, { name: cleanName(name), owner_team: ownerClean === '' ? null : ownerClean }),
    onSuccess: async (service) => {
      await refresh();
      onDone(service);
    },
    onError: (error) => {
      const problem = readServerProblem(error);
      setServer(problem);
      // an unknown outcome: the change may be saved, so look at the server's data instead of guessing. Not awaited (T-460): an awaited
      // onError keeps the mutation pending, so the dialog would stay locked (a busy submit, Cancel disabled) for the whole re-read.
      if (problem.kind === 'unknown') void refresh();
    },
  });

  const submit = (e: FormEvent): void => {
    e.preventDefault();
    setSubmitted(true);
    if (mutation.isPending || nameError !== null || ownerError !== null || unchanged) return;
    if (!updateRequestIsValid({ name: cleanName(name), owner_team: ownerClean === '' ? null : ownerClean })) {
      setServer({ kind: 'other' });
      return;
    }
    // Q-124: a Terraform service is saved only after the person agrees that the next apply may overwrite the change (no refusal)
    terraform.guard(() => {
      setServer(null);
      mutation.mutate();
    });
  };

  const nameKey = { required: 'nameRequired', invalid: 'nameInvalid', taken: 'nameTaken' } as const;
  const nameText = server?.kind === 'conflict' ? t('nameTaken') : nameError === null || (!submitted && nameError === 'required') ? null : t(nameKey[nameError]);
  const ownerText = ownerError === null ? null : t('ownerInvalid');
  const failure = server === null || server.kind === 'conflict' ? null : failureText(server, t);

  return (
    <>
      <Dialog
        open
        onClose={() => { if (!mutation.isPending) onClose(); }}
        title={t('editTitle')}
        actions={
          <>
            <Button variant="ghost" onClick={onClose} disabled={mutation.isPending}>{t('cancel')}</Button>
            <Button variant="primary" type="submit" form="svc-edit-form" loading={mutation.isPending} disabled={unchanged}>
              {mutation.isPending ? t('saving') : t('editSubmit')}
            </Button>
          </>
        }
      >
        <form id="svc-edit-form" className="svc-form" onSubmit={submit} noValidate>
          {failure !== null && (
            <Banner tone="notice" icon={<Warning size={20} />} title={failure.title} announce="assertive">{failure.text}</Banner>
          )}
          <Field label={t('nameLabel')} hint={t('nameHint')} error={nameText} required>
            {(control) => <Input {...control} value={name} maxLength={200} autoComplete="off" onChange={(e) => { setName(e.target.value); setServer(null); }} />}
          </Field>
          <Field label={t('ownerLabel')} hint={t('ownerHint')} error={ownerText}>
            {(control) => <Input {...control} value={owner} maxLength={200} autoComplete="off" onChange={(e) => { setOwner(e.target.value); setServer(null); }} />}
          </Field>
          <p className="svc-quiet">{t('editTypeFixed')}</p>
          {managed && <p className="svc-quiet">{t('terraformChange')}</p>}
        </form>
      </Dialog>
      {/* a sibling, not a child: no event of the question bubbles through the form of the dialog under it */}
      {terraform.dialog}
    </>
  );
}
