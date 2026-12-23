import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Dialog, DialogText } from '@dozor/ui/dialog';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { useMutation } from '@tanstack/react-query';
import { useRef, useState, type ReactNode } from 'react';
import { readDeleteProblem, type DeleteProblem } from './logic';
import { messages } from './messages';
import { isTerraform } from './Terraform';
import { useRefreshServices, useServiceLists } from './useServices';

interface ConfirmDeleteProps {
  title: string;
  submit: string;
  /** What to say when nobody knows whether the delete went through. */
  maybeText: string;
  remove: () => Promise<void>;
  /** Reads again what the delete may already have changed, after an unknown outcome. */
  reread: () => Promise<void>;
  onClose: () => void;
  /** Deleted now, or gone already (404): the state that was wanted. */
  onDone: () => void;
  /** What goes with it and what stays. */
  children: ReactNode;
}

/**
 * The confirmation of a delete (T-389). The mockups draw no delete dialog; this follows the danger dialogs of the app (environments,
 * agents, secrets): an alertdialog whose focus starts on "Cancel", the safe choice, that says what is lost, and asks for no typed name
 * (no screen of the app or the mockups does). A failure keeps it open: an unknown outcome says "may already be deleted" and reads the
 * data again (as the address dialog does), and a repeat is safe (the API answers 204 or 404, and 404 is done).
 */
function ConfirmDelete({ title, submit, maybeText, remove, reread, onClose, onDone, children }: ConfirmDeleteProps) {
  const t = messages.useT();
  const cancel = useRef<HTMLButtonElement>(null);
  const [problem, setProblem] = useState<Exclude<DeleteProblem, 'gone'> | null>(null);
  const mutation = useMutation({
    mutationFn: remove,
    onSuccess: () => { onDone(); },
    onError: (error) => {
      const next = readDeleteProblem(error);
      if (next === 'gone') {
        onDone();
        return;
      }
      setProblem(next);
      // the delete may have gone through: the lists behind the dialog show what the server has now. Not awaited (T-454): an awaited
      // onError keeps the mutation pending, so the dialog would stay locked («Удаляем…», Cancel disabled) for the whole re-read.
      if (next === 'unknown') void reread();
    },
  });

  let banner = null;
  if (problem === 'unknown') {
    banner = <Banner tone="notice" icon={<Warning size={20} />} title={t('deleteMaybeTitle')} announce="assertive">{maybeText}</Banner>;
  } else if (problem !== null) {
    banner = <Banner tone="problem" icon={<Warning size={20} />} title={t('deleteFailedTitle')} announce="assertive">{problem === 'forbidden' ? t('forbiddenText') : t('deleteFailedText')}</Banner>;
  }

  return (
    <Dialog
      open
      role="alertdialog"
      initialFocus={cancel}
      onClose={() => { if (!mutation.isPending) onClose(); }}
      title={title}
      actions={
        <>
          <Button ref={cancel} variant="ghost" onClick={onClose} disabled={mutation.isPending}>{t('cancel')}</Button>
          <Button variant="primary" loading={mutation.isPending} onClick={() => { setProblem(null); mutation.mutate(); }}>
            {mutation.isPending ? t('deleting') : submit}
          </Button>
        </>
      }
    >
      <div className="svc-form">
        {children}
        {banner}
      </div>
    </Dialog>
  );
}

export interface DeleteServiceDialogProps {
  name: string;
  /** `managed_by` of the service: a Terraform one may come back with the next apply. */
  managedBy: string | null;
  remove: () => Promise<void>;
  onClose: () => void;
  onDone: () => void;
}

/** S3: delete a service. The list is the cascade of the database (services/source.ts, T-389). */
export function DeleteServiceDialog({ name, managedBy, remove, onClose, onDone }: DeleteServiceDialogProps) {
  const t = messages.useT();
  // only the lists: the service's own screen and tabs, behind the dialog, would turn into "not found" if it is gone
  const { reread } = useServiceLists();
  return (
    <ConfirmDelete title={t('deleteServiceTitle', { name })} submit={t('deleteServiceSubmit')} maybeText={t('deleteServiceMaybeText')} remove={remove} reread={reread} onClose={onClose} onDone={onDone}>
      <DialogText>{t('deleteServiceLead')}</DialogText>
      <ul className="svc-lost">
        <li>{t('deleteServiceEnvs')}</li>
        <li>{t('deleteServiceChecks')}</li>
        <li>{t('deleteServiceDeps')}</li>
        <li>{t('deleteServiceDeploys')}</li>
        <li>{t('deleteServicePolicies')}</li>
      </ul>
      <DialogText>{t('deleteServiceKeeps')}</DialogText>
      {isTerraform(managedBy) && <DialogText>{t('deleteTerraform')}</DialogText>}
    </ConfirmDelete>
  );
}

export interface DeleteCheckDialogProps {
  /** What the person knows the check by (method and path, or its kind). */
  name: string;
  /** `managed_by` of the service of the check (a check has no mark of its own): a check of its configuration may come back. */
  managedBy: string | null;
  remove: () => Promise<void>;
  onClose: () => void;
  /** `notice`: the sentence for the status line of the screen the person lands on. */
  onDone: (notice: string) => void;
}

/** S3 (a row of the endpoints) and K1 (a saved check): delete one check. */
export function DeleteCheckDialog({ name, managedBy, remove, onClose, onDone }: DeleteCheckDialogProps) {
  const t = messages.useT();
  const reread = useRefreshServices();
  return (
    <ConfirmDelete
      title={t('deleteCheckTitle', { name })}
      submit={t('deleteCheckSubmit')}
      maybeText={t('deleteCheckMaybeText')}
      remove={remove}
      reread={reread}
      onClose={onClose}
      onDone={() => { onDone(t('deleteCheckDone', { name })); }}
    >
      <DialogText>{t('deleteCheckLead')}</DialogText>
      <DialogText>{t('deleteCheckKeeps')}</DialogText>
      {isTerraform(managedBy) && <DialogText>{t('deleteCheckTerraform')}</DialogText>}
    </ConfirmDelete>
  );
}
