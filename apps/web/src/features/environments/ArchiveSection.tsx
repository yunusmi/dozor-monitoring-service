import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { ArrowCounterClockwise } from '@phosphor-icons/react/dist/ssr/ArrowCounterClockwise';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { useState } from 'react';
import { queryKey, useFormat } from '../../app/public';
import { messages } from './messages';
import type { EnvironmentRecord } from './contract';
import type { EnvironmentRow, EnvironmentsSource } from './source';
import { readServerProblem, useArchivedList, useEnvironmentsScope, useRefreshEnvironments, type ServerProblem } from './useEnvironments';

/** Q-65: the restore window after archiving. */
export const RESTORE_DAYS = 30;
const DAY_MS = 86_400_000;

/** The moment (date and time) up to which an archived environment can be restored, or null when the archive time is unknown (then no date is promised). */
export function restoreDeadline(row: EnvironmentRow): Date | null {
  if (row.archivedAt === null) return null;
  const at = Date.parse(row.archivedAt);
  return Number.isNaN(at) ? null : new Date(at + RESTORE_DAYS * DAY_MS);
}

const yearOf = (zone: string, at: Date): string => new Intl.DateTimeFormat('en', { timeZone: zone, year: 'numeric' }).format(at);

/** The deadline as one formatted string in the configured zone; the year appears only when it is not the current one (compared in the same zone). */
export function formatRestoreDeadline(f: { timeZone: string; date: (value: Date, options?: Intl.DateTimeFormatOptions) => string }, deadline: Date, now: Date = new Date()): string {
  const withYear = yearOf(f.timeZone, deadline) !== yearOf(f.timeZone, now);
  return f.date(deadline, { day: 'numeric', month: 'short', ...(withYear ? { year: 'numeric' as const } : {}), hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
}

export interface ArchiveSectionProps {
  source: EnvironmentsSource;
  /** Announce the news through the screen's live region. */
  onRestored: (env: EnvironmentRecord) => void;
}

/** The archived environments with a restore action. Shown to those who may manage environments; nothing is shown when the archive is empty. */
export function ArchiveSection({ source, onRestored }: ArchiveSectionProps) {
  const t = messages.useT();
  const f = useFormat();
  const list = useArchivedList(source, true);
  const refresh = useRefreshEnvironments();
  const client = useQueryClient();
  const scope = useEnvironmentsScope();
  const [problem, setProblem] = useState<ServerProblem | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const restore = useMutation({
    mutationFn: (id: string) => source.restore(id),
    onMutate: (id) => { setProblem(null); setBusyId(id); },
    onSuccess: async (env) => {
      // the restored row leaves the archived list at once: a second click on it would only meet a 404 and a false "expired"
      client.setQueryData<readonly EnvironmentRow[]>(queryKey(scope, 'environments', 'archived'), (rows) => rows?.filter((r) => r.id !== env.id));
      // the news first: the write is done, the reload of the session may take long (or fail) and must not hold it back
      onRestored(env);
      setBusyId(null);
      await refresh();
    },
    onError: async (error) => {
      const next = readServerProblem(error);
      setProblem(next);
      // unknown outcome or a vanished row: look at the server again instead of guessing
      if (next.kind === 'unknown' || next.kind === 'gone') await refresh();
    },
    onSettled: () => { setBusyId(null); },
  });

  if (list.isPending) return <p className="env-quiet" role="status" aria-busy="true">{t('archiveLoading')}</p>;
  if (list.isError) {
    return (
      <Banner tone="notice" icon={<Warning size={20} />} title={t('archiveErrorTitle')} announce="assertive" action={<Button variant="ghost" onClick={() => { void list.refetch(); }}>{t('retry')}</Button>}>
        {t('errorText')}
      </Banner>
    );
  }
  const rows = list.data;
  if (rows.length === 0) return null;

  const problemText = problem === null ? null : problem.kind === 'conflict' ? t('restoreTakenText') : problem.kind === 'gone' ? t('restoreGoneText') : problem.kind === 'forbidden' ? t('forbiddenText') : problem.kind === 'unknown' ? t('maybeSavedText') : t('saveFailedText');
  const problemTitle = problem?.kind === 'unknown' ? t('maybeSavedTitle') : t('restoreFailedTitle');

  return (
    <section className="env-archive" aria-labelledby="env-archive-title">
      <h2 id="env-archive-title" className="env-archive-title">{t('archiveTitle')}</h2>
      <p className="env-quiet">{t('archiveLead')}</p>
      {problemText !== null && (
        <Banner tone="notice" icon={<Warning size={20} />} title={problemTitle} announce="assertive">{problemText}</Banner>
      )}
      <ul className="env-list" aria-label={t('archiveListLabel')}>
        {rows.map((env) => {
          const deadline = restoreDeadline(env);
          return (
            <li key={env.id} className="env-row">
              <div className="env-row-main">
                <span className="env-row-name">{env.name}</span>
                <span className="env-row-key env-mono">{t('keyPrefix')}: {env.key}</span>
                {deadline !== null && <span className="env-quiet">{t('restoreUntil', { date: formatRestoreDeadline(f, deadline) })}</span>}
              </div>
              <div className="env-row-actions">
                <Button
                  variant="ghost"
                  icon={<ArrowCounterClockwise size={16} />}
                  aria-label={t('restoreLabel', { name: env.name })}
                  loading={busyId === env.id}
                  disabled={busyId !== null}
                  onClick={() => { restore.mutate(env.id); }}
                >
                  {busyId === env.id ? t('restoring') : t('restore')}
                </Button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
