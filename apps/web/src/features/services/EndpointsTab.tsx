import { EmptyState } from '@dozor/ui/empty-state';
import { Table, Td, Th } from '@dozor/ui/table';
import { Tag } from '@dozor/ui/tag';
import { UptimeBars } from '@dozor/ui/uptime-bars';
import { PencilSimple } from '@phosphor-icons/react/dist/ssr/PencilSimple';
import { Pulse } from '@phosphor-icons/react/dist/ssr/Pulse';
import { Link } from '@tanstack/react-router';
import { useMemo } from 'react';
import { isEditableCheckKind } from './contract';
import { belongsTo, isNotRunning } from './logic';
import { messages } from './messages';
import { kindLabelKey } from './present';
import { TabState } from './states';
import type { CheckRow, ServicesSource } from './source';
import { useCheckList } from './useServices';

type T = ReturnType<typeof messages.useT>;

export function everyText(t: T, seconds: number | null): string {
  if (seconds === null) return t('latencyNone');
  if (seconds % 3600 === 0) return t('everyHours', { count: seconds / 3600 });
  if (seconds % 60 === 0) return t('everyMinutes', { count: seconds / 60 });
  return t('everySeconds', { count: seconds });
}

function expectText(t: T, row: CheckRow): string {
  const http = row.http;
  if (http === null) return '';
  const parts: string[] = [];
  if (http.status !== null) parts.push(t('expectStatus', { status: http.status }));
  if (http.jsonPath !== null) parts.push(http.equals === null ? http.jsonPath : t('expectJson', { path: http.jsonPath, value: http.equals }));
  if (http.maxMs !== null) parts.push(t('expectMax', { ms: http.maxMs }));
  return parts.length === 0 ? t('expectNone') : parts.join(' · ');
}

/** Endpoints are the checks that are not SSL (K4 has the certificates). A check limited to other environments is not shown here. */
export const endpointsOf = (checks: readonly CheckRow[], envId: string | null): CheckRow[] =>
  checks.filter((c) => c.kind !== 'ssl' && belongsTo(c, envId));

export function EndpointsTab({ source, serviceId, envId, mayAdd }: { source: ServicesSource; serviceId: string; envId: string | null; mayAdd: boolean }) {
  const t = messages.useT();
  const query = useCheckList(source, serviceId, envId, true);
  const rows = useMemo(() => endpointsOf(query.data ?? [], envId), [query.data, envId]);
  const state = <TabState query={query} loading="endpointsLoading" errorTitle="tabErrorTitle" />;
  if (!query.isSuccess) return state;
  // route of features/checks (T-040), minRole engineer; the path is hardcoded: app/public does not export it
  const add = mayAdd ? <Link to="/services/$serviceId/checks/new" params={{ serviceId }} className="svc-section-link">{t('addEndpoint')}</Link> : null;
  if (rows.length === 0) {
    return <>{add}<EmptyState className="svc-empty" icon={<Pulse size={30} />} titleLevel={3} title={t('endpointsEmptyTitle')} description={t('endpointsEmptyText')} /></>;
  }
  return (
    <div className="svc-scroll">
      {add}
      <Table caption={t('endpointsTitle')} className="svc-table svc-endpoints">
        <thead>
          <tr>
            <Th>{t('colEndpoint')}</Th>
            <Th>{t('colRecent')}</Th>
            <Th numeric>{t('colLatency')}</Th>
            <Th numeric>{t('colEvery')}</Th>
            {mayAdd && <Th><span className="dz-sr-only">{t('colActions')}</span></Th>}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const recent = row.stats?.recent ?? [];
            const failing = recent[recent.length - 1] === 'down';
            const down = recent.filter((r) => r === 'down').length;
            return (
              <tr key={row.id} className={failing ? 'svc-row-bad' : undefined}>
                <Td>
                  {row.http === null ? (
                    <span className="svc-endpoint"><Tag variant="neutral">{t(kindLabelKey(row.kind))}</Tag></span>
                  ) : (
                    <span className="svc-endpoint">
                      <span className="svc-mono"><span className="svc-method">{row.http.method}</span> {row.http.path}</span>
                      <span className="svc-meta">{expectText(t, row)}</span>
                    </span>
                  )}
                </Td>
                <Td>
                  {isNotRunning(row) ? (
                    <Tag variant="outline" title={t('notRunningHint')}>{t('notRunning')}</Tag>
                  ) : row.stats === null || recent.length === 0 ? (
                    <span className="svc-quiet">{t('recentNone')}</span>
                  ) : (
                    <UptimeBars days={recent.map((r) => ({ state: r }))} label={t('recentLabel', { count: recent.length, down })} />
                  )}
                </Td>
                <Td numeric className={failing ? 'svc-bad' : 'svc-meta'}>{row.stats?.p95Ms == null ? t('latencyNone') : t('latencyMs', { ms: Math.round(row.stats.p95Ms) })}</Td>
                <Td numeric className="svc-meta">{everyText(t, row.intervalS)}</Td>
                {mayAdd && (
                  <Td>
                    {/* K1 for a saved check: route of features/checks, minRole engineer (the path is hardcoded: app/public does not export it);
                        a kind of a newer server has no form here, so no link */}
                    {isEditableCheckKind(row.kind) && (
                      <Link to="/services/$serviceId/checks/$checkId/edit" params={{ serviceId, checkId: row.id }} className="svc-edit-link" aria-label={t('editCheck', { name: row.http === null ? t(kindLabelKey(row.kind)) : `${row.http.method} ${row.http.path}` })}>
                        <PencilSimple size={16} aria-hidden="true" />
                      </Link>
                    )}
                  </Td>
                )}
              </tr>
            );
          })}
        </tbody>
      </Table>
    </div>
  );
}
