import { EmptyState } from '@dozor/ui/empty-state';
import { Tag } from '@dozor/ui/tag';
import { ShieldCheck } from '@phosphor-icons/react/dist/ssr/ShieldCheck';
import { useMemo } from 'react';
import { useFormat } from '../../app/public';
import { certLevel, daysLeft } from './logic';
import { messages } from './messages';
import { TabState } from './states';
import type { CheckRow, ServicesSource } from './source';
import { useCheckList } from './useServices';

const LEVEL_KEY = { ok: 'sslLevelOk', warn: 'sslLevelWarn', crit: 'sslLevelCrit' } as const;
const LEVEL_TAG = { ok: 'neutral', warn: 'accent-2', crit: 'accent' } as const;

export const sslOf = (checks: readonly CheckRow[], envId: string | null): CheckRow[] =>
  checks.filter((c) => c.kind === 'ssl' && c.ssl !== null && (c.envIds === null || envId === null || c.envIds.includes(envId)));

/** K4. Healthy is grey and quiet; only a certificate close to its end carries the accent. */
export function SslTab({ source, serviceId, envId }: { source: ServicesSource; serviceId: string; envId: string | null }) {
  const t = messages.useT();
  const format = useFormat();
  const query = useCheckList(source, serviceId, envId, true);
  const rows = useMemo(() => sslOf(query.data ?? [], envId), [query.data, envId]);
  const now = useMemo(() => new Date(), []);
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
        const days = cert === null ? null : daysLeft(cert.expiresAt, now);
        const level = days === null ? null : certLevel(days, ssl.warnDays, ssl.critDays);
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
