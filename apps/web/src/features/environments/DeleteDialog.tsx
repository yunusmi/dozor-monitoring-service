import { useMutation } from '@tanstack/react-query';
import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Dialog, DialogText } from '@dozor/ui/dialog';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { useState } from 'react';
import { messages } from './messages';
import type { EnvironmentRow, EnvironmentsSource } from './source';
import { failureText, readInUse, readServerProblem, useRefreshEnvironments, type ServerProblem } from './useEnvironments';

export interface DeleteDialogProps {
  source: EnvironmentsSource;
  target: EnvironmentRow;
  onClose: () => void;
  onDone: () => void;
}

type Failure = { kind: 'in-use'; agents: boolean; scopes: boolean } | ServerProblem;

/**
 * Q-65: "deleting" an environment ARCHIVES it for 30 days. The dialog says what happens at once, what can be restored and when the data
 * is erased. An alertdialog: the focus starts on "Cancel", the safe choice. A 409 `conflict` names what still depends on the
 * environment; a 409 `invalid_state` is the production rule (the company's mandatory, so never the last, environment).
 */
export function DeleteDialog({ source, target, onClose, onDone }: DeleteDialogProps) {
  const t = messages.useT();
  const refresh = useRefreshEnvironments();
  const [problem, setProblem] = useState<Failure | null>(null);

  const mutation = useMutation({
    mutationFn: () => source.remove(target.id),
    onSuccess: async () => {
      // the archive is done: close first, the session reload follows and must not hold the dialog open
      onDone();
      await refresh();
    },
    onError: async (error) => {
      const inUse = readInUse(error);
      const next: Failure = inUse === null ? readServerProblem(error) : { kind: 'in-use', ...inUse };
      // it is gone already (another admin, or the first try went through): that is the state we wanted
      if (next.kind === 'gone') {
        onDone();
        await refresh();
        return;
      }
      setProblem(next);
      // an unknown outcome: it may be archived already, so refresh the list instead of guessing (a retry then answers 404 = done)
      if (next.kind === 'unknown') await refresh();
    },
  });

  return (
    <Dialog
      open
      role="alertdialog"
      onClose={() => { if (!mutation.isPending) onClose(); }}
      title={t('deleteTitle', { name: target.name })}
      actions={
        <>
          <Button variant="ghost" onClick={onClose} disabled={mutation.isPending}>{t('cancel')}</Button>
          <Button variant="primary" loading={mutation.isPending} onClick={() => { setProblem(null); mutation.mutate(); }}>
            {mutation.isPending ? t('deleting') : t('deleteSubmit')}
          </Button>
        </>
      }
    >
      <DialogText>{t('deleteLead')}</DialogText>
      <ul className="env-lost">
        <li>{t('archiveStopsChecks')}</li>
        <li>{t('archiveResolves')}</li>
        <li>{t('archiveScope')}</li>
      </ul>
      <DialogText>{t('archiveRestore')}</DialogText>
      <DialogText>{t('archiveAfter')}</DialogText>
      {problem?.kind === 'in-use' && (
        <Banner tone="notice" icon={<Warning size={20} />} title={t('blockedTitle')} announce="assertive">
          <p>{t('blockedLead')}</p>
          <ul className="env-lost">
            {problem.agents && <li>{t('blockedAgents')}</li>}
            {problem.scopes && <li>{t('blockedScopes')}</li>}
          </ul>
        </Banner>
      )}
      {problem?.kind === 'state' && (
        <Banner tone="notice" icon={<Warning size={20} />} title={t('blockedTitle')} announce="assertive">
          {t('productionText')}
        </Banner>
      )}
      {problem !== null && problem.kind !== 'in-use' && problem.kind !== 'state' && (
        <Banner tone="notice" icon={<Warning size={20} />} title={failureText(problem, t).title} announce="assertive">
          {failureText(problem, t).text}
        </Banner>
      )}
    </Dialog>
  );
}
