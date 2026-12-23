import { useQuery } from '@tanstack/react-query';
import { Button } from '@dozor/ui/button';
import { EmptyState } from '@dozor/ui/empty-state';
import { Progress } from '@dozor/ui/progress';
import { Tag } from '@dozor/ui/tag';
import { LockSimple } from '@phosphor-icons/react/dist/ssr/LockSimple';
import { PencilSimple } from '@phosphor-icons/react/dist/ssr/PencilSimple';
import { ShieldCheck } from '@phosphor-icons/react/dist/ssr/ShieldCheck';
import { Link } from '@tanstack/react-router';
import { useMemo } from 'react';
import { queryKey, useFormat } from '../../app/public';
import { barPercent, certView, isProblem, NOTHING_LATEST, type CertView } from '../checks/cert';
import { certTexts, daysText, LEVEL_TAG } from '../checks/CertInfo';
import { messages as certMessages } from '../checks/messages';
import { isEditableCheckKind, type SslView } from './contract';
import { belongsTo, isNotRunning } from './logic';
import { messages } from './messages';
import { TabState } from './states';
import type { CheckRow, ServicesSource } from './source';
import { retryOnce, useCheckList, useServicesScope } from './useServices';

export const sslOf = (checks: readonly CheckRow[], envId: string | null): CheckRow[] =>
  checks.filter((c) => c.kind === 'ssl' && c.ssl !== null && belongsTo(c, envId));

const NO_READING: CertView = { source: 'none' };
const LEVEL_KEY = { ok: 'sslLevelOk', warning: 'sslLevelWarn', critical: 'sslLevelCrit', failed: 'sslLevelFailed' } as const;

/**
 * K4. One row per SSL check of the service: the certificate the API serves on the recent results of the check (T-350), read and judged
 * the way G1 and K1 read it (features/checks: `latest`, `certView`, `certTexts`), so the three screens say the same about one check.
 * Healthy is grey and quiet; only a certificate close to its end, or a failure, carries the accent. Without a reading nothing is valid.
 */
export function SslTab({ source, serviceId, envId, mayChange = false }: { source: ServicesSource; serviceId: string; envId: string | null; mayChange?: boolean }) {
  const t = messages.useT();
  const query = useCheckList(source, serviceId, envId, true);
  const rows = useMemo(() => sslOf(query.data ?? [], envId), [query.data, envId]);
  if (!query.isSuccess) return <TabState query={query} loading="sslLoading" errorTitle="tabErrorTitle" />;
  if (rows.length === 0) {
    return <EmptyState className="svc-empty" icon={<ShieldCheck size={30} />} titleLevel={3} title={t('sslEmptyTitle')} description={t('sslEmptyText')} />;
  }
  return (
    <>
      {/* no environment in view: no result speaks for a certificate; said once here, not "no data" on every row */}
      {envId === null && <p className="svc-quiet">{t('sslNoEnv')}</p>}
      <ul className="svc-list" aria-label={t('sslListLabel')}>
        {rows.map((row) => (row.ssl === null ? null : <CertRow key={row.id} source={source} row={row} ssl={row.ssl} serviceId={serviceId} envId={envId} mayChange={mayChange} />))}
      </ul>
    </>
  );
}

interface CertRowProps {
  readonly source: ServicesSource;
  readonly row: CheckRow;
  readonly ssl: SslView;
  readonly serviceId: string;
  readonly envId: string | null;
  readonly mayChange: boolean;
}

function CertRow({ source, row, ssl, serviceId, envId, mayChange }: CertRowProps) {
  const t = messages.useT();
  const ct = certMessages.useT();
  const format = useFormat();
  const scope = useServicesScope(envId);
  const notRunning = isNotRunning(row);
  // the results are of one environment; a check that runs nowhere has none that speak for it now
  const reads = envId !== null && !notRunning;
  // the key of features/checks (CertInfo): one cache for G1, K1 and K4; `check.result` events refresh the resource `checks`
  const query = useQuery({
    queryKey: queryKey(scope, 'checks', 'latest', row.id, row.runFrom.join('+')),
    queryFn: ({ signal }) => (envId === null ? Promise.resolve(NOTHING_LATEST) : source.latest(row.id, envId, signal, row.runFrom)),
    enabled: reads,
    retry: retryOnce,
  });
  const view = !reads ? NO_READING : query.data === undefined ? null : certView(query.data.cert, { warnDays: ssl.warnDays, critDays: ssl.critDays }, query.data.result);
  const texts = view === null ? null : certTexts(ct, format, view);
  const problem = view !== null && isProblem(view);
  const days = view?.source === 'cert' ? view.daysLeft : null;
  const host = ssl.port === 443 ? ssl.host : `${ssl.host}:${ssl.port}`;
  return (
    <li className="svc-list-row svc-cert">
      <span className="svc-list-main">
        <span className="svc-cert-head">
          <LockSimple size={16} aria-hidden="true" className={problem ? 'svc-cert-icon-bad' : 'svc-cert-icon'} />
          <span className="svc-mono svc-cert-host">{host}</span>
        </span>
        {days !== null && <Progress value={barPercent(days)} label={daysText(ct, days)} className={`svc-cert-bar svc-cert-bar-${texts?.tone ?? 'quiet'}`} />}
        {reads && query.isPending && <span className="svc-meta" role="status" aria-busy="true">{ct('certReading')}</span>}
        {reads && query.isError && (
          <span className="svc-meta" role="alert">
            {ct('certErrorText')} <Button variant="ghost" onClick={() => { void query.refetch(); }}>{ct('certRetry')}</Button>
          </span>
        )}
        {envId !== null && view !== null && texts !== null && (
          <span className={`svc-meta svc-cert-${texts.tone}`}>
            {texts.meta}
            {view.source !== 'none' && <span className="svc-cert-at"> · {ct('certAt', { date: format.dateTime(view.at) })}</span>}
          </span>
        )}
        {/* a newer result that says worse than the certificate: its words with its own time, never under the certificate's time */}
        {texts !== null && texts.problem !== null && view?.source === 'cert' && view.problemAt !== null && (
          <span className={`svc-meta svc-cert-${texts.tone}`}>
            {texts.problem}
            <span className="svc-cert-at"> · {ct('certAt', { date: format.dateTime(view.problemAt) })}</span>
          </span>
        )}
        <span className="svc-quiet">{t('sslThresholds', { warn: ssl.warnDays, crit: ssl.critDays })}</span>
      </span>
      {notRunning && (
        <span className="svc-list-tags"><Tag variant="outline" title={t('notRunningHint')}>{t('notRunning')}</Tag></span>
      )}
      {mayChange && isEditableCheckKind(row.kind) && (
        <Link to="/services/$serviceId/checks/$checkId/edit" params={{ serviceId, checkId: row.id }} className="svc-edit-link" aria-label={t('editCheck', { name: host })}>
          <PencilSimple size={16} aria-hidden="true" />
        </Link>
      )}
      {view?.source === 'cert' && texts !== null && texts.days !== null && (
        <span className="svc-list-tags">
          <span className={view.level === 'ok' ? 'svc-meta' : 'svc-bad'}>{texts.days}</span>
          {/* the level in words too: a colour alone says nothing to a screen reader */}
          <Tag variant={LEVEL_TAG[view.level]}>{t(LEVEL_KEY[view.level])}</Tag>
        </span>
      )}
    </li>
  );
}
