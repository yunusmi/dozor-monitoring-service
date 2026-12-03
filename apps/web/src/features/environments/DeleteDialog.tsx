import { useMutation } from '@tanstack/react-query';
import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Dialog, DialogText } from '@dozor/ui/dialog';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { useState } from 'react';
import { messages } from './messages';
import type { EnvironmentRow, EnvironmentsSource } from './source';
import { readServerProblem, useRefreshEnvironments, type ServerProblem } from './useEnvironments';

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
  const summary = target.summary;

  const mutation = useMutation({
    mutationFn: () => source.remove(target.id),
    onSuccess: async () => {
      await refresh();
      onDone();
    },
    onError: (error) => { setProblem(readServerProblem(error)); },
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
        <li>{summary === null ? t('lostUrls') : t('lostUrlsCount', { count: summary.services })}</li>
        <li>{summary === null ? t('lostChecks') : t('lostChecksCount', { count: summary.checks })}</li>
        <li>{t('lostIncidents')}</li>
        <li>{t('lostOncall')}</li>
      </ul>
      <DialogText>{t('deleteKeeps')}</DialogText>
      {summary !== null && summary.openIncidents > 0 && (
        <Banner tone="problem" icon={<Warning size={20} />} title={t('deleteOpenIncidents', { count: summary.openIncidents })} />
      )}
      {problem !== null && (
        <Banner tone="notice" icon={<Warning size={20} />} title={t('saveFailedTitle')} announce="assertive">
          {problem.kind === 'forbidden' ? t('forbiddenText') : t('saveFailedText')}
        </Banner>
      )}
    </Dialog>
  );
}
