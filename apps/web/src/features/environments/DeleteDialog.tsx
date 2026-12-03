import { useMutation } from '@tanstack/react-query';
import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Dialog, DialogText } from '@dozor/ui/dialog';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { useState } from 'react';
import { messages } from './messages';
import type { EnvironmentRow, EnvironmentsSource } from './source';
import { failureText, readServerProblem, useRefreshEnvironments, type ServerProblem } from './useEnvironments';

export interface DeleteDialogProps {
  source: EnvironmentsSource;
  target: EnvironmentRow;
  onClose: () => void;
  onDone: () => void;
}

/** BUSINESS_LOGIC / mockup: deleting asks first and says what is lost. An alertdialog: the focus starts on "Cancel", the safe choice. */
export function DeleteDialog({ source, target, onClose, onDone }: DeleteDialogProps) {
  const t = messages.useT();
  const refresh = useRefreshEnvironments();
  const [problem, setProblem] = useState<ServerProblem | null>(null);

  const mutation = useMutation({
    mutationFn: () => source.remove(target.id),
    onSuccess: async () => {
      await refresh();
      onDone();
    },
    onError: async (error) => {
      const next = readServerProblem(error);
      setProblem(next);
      // an unknown outcome: it may be deleted already, so refresh the list instead of guessing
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
        <li>{t('lostResults')}</li>
        <li>{t('lostSecrets')}</li>
        <li>{t('lostDeploys')}</li>
        <li>{t('lostAgents')}</li>
        <li>{t('lostScope')}</li>
      </ul>
      <DialogText>{t('deleteIrreversible')}</DialogText>
      {problem !== null && (
        <Banner tone="notice" icon={<Warning size={20} />} title={failureText(problem, t).title} announce="assertive">
          {failureText(problem, t).text}
        </Banner>
      )}
    </Dialog>
  );
}
