import { Card } from '@dozor/ui/card';
import { EmptyState } from '@dozor/ui/empty-state';
import { KpiCard } from '@dozor/ui/kpi-card';
import { Segmented } from '@dozor/ui/segmented';
import { Table, Td, Th } from '@dozor/ui/table';
import { ChartLineUp } from '@phosphor-icons/react/dist/ssr/ChartLineUp';
import { useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { queryKey, useApi, useFormat, useSession } from '../../app/public';
import { QueryState, retryOnce, useDemoOrHttp } from '../slo/shared';
import { LatencyChart, msText, P95_LIMIT_MS } from './LatencyChart';
import { messages } from './messages';
import { ServiceFrame, useServiceId } from './ServiceFrame';
import { createHttpServiceOpsSource, type MetricsRange, type ServiceOpsSource } from './source';
import './deploys.css';

const RANGE_MS: Record<MetricsRange, number> = { '1h': 3_600_000, '24h': 86_400_000, '7d': 7 * 86_400_000 };

/** K3. `source`, `serviceId` and `now` are explicit parameters: tests bring a fake and a clock. */
export function MetricsView({ source, serviceId, now = Date.now }: { source: ServiceOpsSource; serviceId: string; now?: () => number }) {
  const t = messages.useT();
  const format = useFormat();
  const { company, environment } = useSession();
  const envId = environment?.id ?? null;
  const orgId = company?.id ?? '';
  const [range, setRange] = useState<MetricsRange>('24h');
  const metrics = useQuery({ queryKey: queryKey({ orgId, envId }, 'service-ops', 'metrics', serviceId, range), queryFn: ({ signal }) => source.metrics(serviceId, envId, range, signal), retry: retryOnce });
  // the deploys only mark the chart: a failed list leaves the chart without marks, it does not hide the metrics
  const deploys = useQuery({ queryKey: queryKey({ orgId, envId }, 'service-ops', 'deploys', serviceId), queryFn: ({ signal }) => source.deploys(serviceId, envId, signal), retry: retryOnce });
  // the right edge of the chart is the moment the data was fetched, so a refetch moves the window with it (not a clock frozen at mount)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const toMs = useMemo(() => now(), [metrics.dataUpdatedAt]);
  const fmt = (n: number): string => format.number(n, { maximumFractionDigits: 1 });
  const texts = { loading: t('loading'), errorTitle: t('errorTitle'), errorText: t('errorText'), retry: t('retry') };

  return (
    <ServiceFrame source={source} serviceId={serviceId} current="metrics">
      {() => {
        const state = QueryState({ query: metrics, texts });
        let body;
        if (state !== null) body = state;
        else if (metrics.data === undefined) body = null;
        else if (metrics.data.source === null) {
          body = <EmptyState icon={<ChartLineUp size={30} />} titleLevel={2} title={t('sourceNoneTitle')} description={t('sourceNoneText')} />;
        } else {
          const m = metrics.data;
          const s = m.summary;
          const rpsDelta = s.rps !== null && s.rpsPrev !== null && s.rpsPrev > 0 ? ((s.rps - s.rpsPrev) / s.rpsPrev) * 100 : null;
          const deltaText = rpsDelta === null ? t('kpiRpsNone') : t('kpiRpsSub', { delta: `${rpsDelta >= 0 ? '+' : '−'}${format.number(Math.round(Math.abs(rpsDelta)))}%` });
          const slow = s.p95 !== null && s.p95 > P95_LIMIT_MS;
          const failing = s.errPctAfterDeploy !== null && s.errPct !== null && s.errPctAfterDeploy > s.errPct;
          body = (
            <>
              <p className="dv-sub dp-source">{t('sourceLine', { kind: m.source?.kind ?? '', metrics: m.source?.metrics.join(', ') ?? '' })}</p>
              <div className="dv-kpis">
                <KpiCard label={t('kpiRps')} value={s.rps === null ? t('noValue') : fmt(s.rps)} sub={deltaText} />
                <KpiCard label={t('kpiP95')} value={msText(t, s.p95, fmt)} sub={t('kpiP95Sub', { limit: msText(t, P95_LIMIT_MS, fmt) })} tone={slow ? 'problem' : 'neutral'} />
                <KpiCard label={t('kpiErr')} value={s.errPct === null ? t('noValue') : `${fmt(s.errPct)}%`} sub={failing ? t('kpiErrAfter', { pct: `${fmt(s.errPctAfterDeploy ?? 0)}%` }) : t('kpiErrNone')} />
                <KpiCard label={t('kpiSql')} value={msText(t, s.sqlP95, fmt)} sub={t('kpiSqlSub')} />
              </div>
              <div className="dp-pair">
                <Card kicker={t('chartTitle')}>
                  <div className="dv-chart-head">
                    <span className="dv-legend">
                      <span className="dv-legend-item"><span className="dv-swatch dv-swatch-mid" aria-hidden="true" />{t('legendP50')}</span>
                      <span className="dv-legend-item"><span className="dv-swatch dv-swatch-neutral" aria-hidden="true" />{t('legendP95')}</span>
                      <span className="dv-legend-item"><span className="dv-swatch dv-swatch-soft" aria-hidden="true" />{t('legendP99')}</span>
                      <span className="dv-legend-item"><span className="dv-swatch dv-swatch-accent" aria-hidden="true" />{t('legendOver')}</span>
                    </span>
                  </div>
                  <LatencyChart points={m.points} deploys={deploys.data ?? []} fromMs={toMs - RANGE_MS[range]} toMs={toMs} />
                </Card>
                <Card kicker={t('routesTitle')}>
                  {m.routes.length === 0 ? (
                    <p className="dv-quiet">{t('routesEmpty')}</p>
                  ) : (
                    <div className="dv-table-wrap">
                      <Table caption={t('routesCaption')} className="dp-routes">
                        <thead><tr><Th>{t('colRoute')}</Th><Th numeric>{t('colRps')}</Th><Th numeric>{t('colP95')}</Th><Th numeric>{t('col5xx')}</Th></tr></thead>
                        <tbody>
                          {m.routes.map((r) => (
                            <tr key={r.route}>
                              <Td className="dv-mono">{r.route}</Td>
                              <Td numeric>{fmt(r.rps)}</Td>
                              <Td numeric className={r.p95 !== null && r.p95 > P95_LIMIT_MS ? 'dv-problem' : undefined}>{msText(t, r.p95, fmt)}</Td>
                              <Td numeric className={r.errPct !== null && r.errPct >= 1 ? 'dv-problem' : undefined}>{r.errPct === null ? t('noValue') : `${fmt(r.errPct)}%`}</Td>
                            </tr>
                          ))}
                        </tbody>
                      </Table>
                    </div>
                  )}
                </Card>
              </div>
            </>
          );
        }
        return (
          <>
            <div className="dv-head">
              <Segmented
                className="dv-push"
                label={t('range')}
                value={range}
                onChange={setRange}
                options={[{ value: '1h', label: t('r1h') }, { value: '24h', label: t('r24h') }, { value: '7d', label: t('r7d') }]}
              />
            </div>
            <div aria-live="polite">{body}</div>
          </>
        );
      }}
    </ServiceFrame>
  );
}

export default function MetricsPage() {
  const api = useApi();
  const serviceId = useServiceId();
  const loadDemo = import.meta.env.DEV && import.meta.env.MODE === 'demo' ? () => import('./fake').then((m) => m.createFakeServiceOpsSource()) : null;
  const source = useDemoOrHttp<ServiceOpsSource>(() => createHttpServiceOpsSource(api), loadDemo, [api]);
  return source === null || serviceId === undefined ? null : <MetricsView source={source} serviceId={serviceId} />;
}
