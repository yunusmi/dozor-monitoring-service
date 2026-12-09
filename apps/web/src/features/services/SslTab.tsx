import { EmptyState } from '@dozor/ui/empty-state';
import { Tag } from '@dozor/ui/tag';
import { PencilSimple } from '@phosphor-icons/react/dist/ssr/PencilSimple';
import { ShieldCheck } from '@phosphor-icons/react/dist/ssr/ShieldCheck';
import { Link } from '@tanstack/react-router';
import { useMemo } from 'react';
import { useFormat } from '../../app/public';
import { evaluateSsl } from '@dozor/core/checks';
import { isEditableCheckKind } from './contract';
import { belongsTo, isNotRunning } from './logic';
import { messages } from './messages';
import { TabState } from './states';
import type { CheckRow, ServicesSource } from './source';
import { useCheckList } from './useServices';

const LEVEL_KEY = { ok: 'sslLevelOk', warning: 'sslLevelWarn', critical: 'sslLevelCrit' } as const;
const LEVEL_TAG = { ok: 'neutral', warning: 'accent-2', critical: 'accent' } as const;

export const sslOf = (checks: readonly CheckRow[], envId: string | null): CheckRow[] =>
  checks.filter((c) => c.kind === 'ssl' && c.ssl !== null && belongsTo(c, envId));

/** K4. Healthy is grey and quiet; only a certificate close to its end carries the accent. */
/** `now` is injected: the days left are a function of the clock, so a test (or a preview) brings its own. */
export function SslTab({ source, serviceId, envId, now, mayChange = false }: { source: ServicesSource; serviceId: string; envId: string | null; now: Date; mayChange?: boolean }) {
  const t = messages.useT();
  const format = useFormat();
  const query = useCheckList(source, serviceId, envId, true);
  const rows = useMemo(() => sslOf(query.data ?? [], envId), [query.data, envId]);
  if (!query.isSuccess) return <TabState query={query} loading="sslLoading" errorTitle="tabErrorTitle" />;
  if (rows.length === 0) {
    return <EmptyState className="svc-empty" icon={<ShieldCheck size={30} />} titleLevel={3} title={t('sslEmptyTitle')} description={t('sslEmptyText')} />;
  }
  return (
    <ul className="svc-list" aria-label={t('sslListLabel')}>
      {rows.map((row) => {
        const ssl = row.ssl;
        if (ssl === null) return null;
        const cert = row.cert;
        // core decides (BUSINESS_LOGIC 3: for SSL the threshold is strict "less than"); `no_data` is shown as no reading
        const evaluation = cert === null || isNotRunning(row) ? null : evaluateSsl(Date.parse(cert.expiresAt), now.getTime(), { warning: ssl.warnDays, critical: ssl.critDays });
        const days = evaluation === null || evaluation.level === 'no_data' ? null : evaluation.daysLeft;
        const level = evaluation === null || evaluation.level === 'no_data' ? null : evaluation.level;
        const host = ssl.port === 443 ? ssl.host : `${ssl.host}:${ssl.port}`;
        return (
          <li key={row.id} className="svc-list-row svc-cert">
            <span className="svc-list-main">
              <span className="svc-mono svc-cert-host">{host}</span>
              <span className="svc-meta">
                {cert === null
                  ? t('sslNoReading')
                  : [cert.issuer === null ? null : t('sslIssuer', { issuer: cert.issuer }), t('sslExpires', { date: format.date(cert.expiresAt, { day: 'numeric', month: 'short', year: 'numeric' }) })].filter((x) => x !== null).join(' · ')}
              </span>
              <span className="svc-quiet">{t('sslThresholds', { warn: ssl.warnDays, crit: ssl.critDays })}</span>
            </span>
            {isNotRunning(row) && (
              <span className="svc-list-tags"><Tag variant="outline" title={t('notRunningHint')}>{t('notRunning')}</Tag></span>
            )}
            {mayChange && isEditableCheckKind(row.kind) && (
              <Link to="/services/$serviceId/checks/$checkId/edit" params={{ serviceId, checkId: row.id }} className="svc-edit-link" aria-label={t('editCheck', { name: host })}>
                <PencilSimple size={16} aria-hidden="true" />
              </Link>
            )}
            {days !== null && level !== null && (
              <span className="svc-list-tags">
                <span className={level === 'ok' ? 'svc-meta' : 'svc-bad'}>{days < 0 ? t('sslExpired') : t('sslDays', { count: days })}</span>
                <Tag variant={LEVEL_TAG[level]}>{t(LEVEL_KEY[level])}</Tag>
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}
