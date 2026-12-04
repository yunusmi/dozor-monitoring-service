import { computeAnalytics, type Analytics, type Comparison } from '@dozor/core/slo';
import { Card } from '@dozor/ui/card';
import { EmptyState } from '@dozor/ui/empty-state';
import { KpiCard } from '@dozor/ui/kpi-card';
import { Segmented } from '@dozor/ui/segmented';
import { Table, Td, Th } from '@dozor/ui/table';
import { ChartBar } from '@phosphor-icons/react/dist/ssr/ChartBar';
import { useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { queryKey, useApi, useFormat, useSession } from '../../app/public';
import { QueryState, retryOnce, useDemoOrHttp } from '../slo/shared';
import { DayChart } from './DayChart';
import { messages } from './messages';
import { createHttpAnalyticsSource, type AnalyticsRecords, type AnalyticsSource } from './source';
import './analytics.css';

const DAY = 86_400_000;
type PeriodDays = 7 | 30 | 90;

/** Night of the on-call load: 22:00 to 08:00 local. No spec number yet: one place to change (open question for the owner). */
export const NIGHT = { fromMinuteOfDay: 22 * 60, toMinuteOfDay: 8 * 60 } as const;
/** A check is "noisy" from this many alerts; the top of the list is cut at LIMIT (mockup: four rows). */
export const NOISY = { minAlerts: 3, limit: 5 } as const;
/** Q-37 is open: whether incidents raised during maintenance count. They are left out here, their alerts count as suppressed. */
const MAINTENANCE_INCIDENTS = 'exclude';

const hhmm = (minute: number): string => `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;

type T = ReturnType<typeof messages.useT>;

export function durationText(t: T, ms: number | null): string {
  if (ms === null) return t('noValue');
  const totalMin = Math.round(ms / 60_000);
  if (ms < 60_000) return t('unitSec', { n: Math.max(0, Math.round(ms / 1000)) });
  if (totalMin < 60) return t('unitMin', { n: totalMin });
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m === 0 ? t('unitHour', { h }) : t('unitHourMin', { h, m });
}

/** The line under a KPI: how the value differs from the previous period. Worse is the only accent. Lower is better for all three numbers. */
function delta(t: T, c: Comparison, available: boolean, kind: 'count' | 'time'): { text: string; worse: boolean } {
  if (!available || c.delta === null) return { text: t('deltaNone'), worse: false };
  if (c.delta === 0) return { text: t('deltaSame'), worse: false };
  const sign = c.delta > 0 ? '+' : '−';
  if (kind === 'count') return { text: t('deltaCount', { sign, count: Math.abs(c.delta) }), worse: c.delta > 0 };
  if (c.deltaShare === null) return { text: t('deltaZeroBase'), worse: c.delta > 0 };
  return { text: t('deltaShare', { sign, pct: Math.max(1, Math.round(Math.abs(c.deltaShare) * 100)) }), worse: c.delta > 0 };
}

function Report({ result, records, zone }: { result: Analytics; records: AnalyticsRecords; zone: string }) {
  const t = messages.useT();
  const format = useFormat();
  const available = records.previousAvailable;
  const count = delta(t, result.count, available, 'count');
  const mtta = delta(t, result.mtta, available, 'time');
  const mttr = delta(t, result.mttr, available, 'time');
  const noisy = result.noisyChecks;
  const maxAlerts = Math.max(1, ...noisy.map((n) => n.alerts));
  const mttaOf = new Map(result.mttaByUser.map((m) => [m.userId, m.mtta]));
  const sub = (d: { text: string; worse: boolean }) => <span className={d.worse ? 'dv-problem' : undefined}>{d.text}</span>;
  return (
    <>
      <div className="dv-kpis">
        <KpiCard label={t('kpiCount')} value={result.count.current ?? 0} sub={sub(count)} tone={count.worse ? 'problem' : 'neutral'} />
        <KpiCard label={t('kpiMtta')} value={durationText(t, result.mtta.current)} sub={sub(mtta)} tone={mtta.worse ? 'problem' : 'neutral'} />
        <KpiCard label={t('kpiMttr')} value={durationText(t, result.mttr.current)} sub={sub(mttr)} tone={mttr.worse ? 'problem' : 'neutral'} />
        <KpiCard label={t('kpiSuppressed')} value={result.suppressedAlerts} sub={t('suppressedSub')} />
      </div>
      <Card kicker={t('chartTitle')}>
        <div className="dv-chart-head">
          <span className="dv-legend">
            <span className="dv-legend-item"><span className="dv-swatch dv-swatch-accent" aria-hidden="true" />{t('legendCritical')}</span>
            <span className="dv-legend-item"><span className="dv-swatch dv-swatch-neutral" aria-hidden="true" />{t('legendWarning')}</span>
          </span>
        </div>
        <DayChart days={result.perDay} />
      </Card>
      <div className="an-pair">
        <Card kicker={t('noisyTitle')}>
          {noisy.length === 0 ? (
            <p className="dv-quiet">{t('noisyEmpty')}</p>
          ) : (
            <ul className="an-noisy" aria-label={t('noisyLabel')}>
              {noisy.map((n) => (
                <li key={n.checkId} className="an-noisy-row">
                  <span className="an-noisy-name">
                    {records.checkNames.get(n.checkId) ?? t('unknownCheck')}
                    {n.suppressed > 0 && <span className="an-sub">{t('noisySuppressed', { count: n.suppressed })}</span>}
                  </span>
                  <span className="dv-bar-track" aria-hidden="true"><span className="dv-bar-fill" style={{ width: `${String((n.alerts / maxAlerts) * 100)}%` }} /></span>
                  <span className="dv-num an-count">{t('noisyAlerts', { count: n.alerts })}</span>
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Card kicker={t('loadTitle')}>
          {records.pages === null ? (
            <p className="dv-quiet">{t('loadNotRecorded')}</p>
          ) : result.onCallLoad.length === 0 ? (
            <p className="dv-quiet">{t('loadEmpty')}</p>
          ) : (
            <Table caption={t('loadCaption')}>
              <thead><tr><Th>{t('colPerson')}</Th><Th numeric>{t('colPages')}</Th><Th numeric>{t('colNight')}</Th><Th numeric>{t('colMtta')}</Th></tr></thead>
              <tbody>
                {result.onCallLoad.map((l) => (
                  <tr key={l.userId}>
                    <Td>{records.userNames.get(l.userId) ?? t('unknownUser')}</Td>
                    <Td numeric>{l.pages}</Td>
                    <Td numeric className={l.nightShare >= 0.5 ? 'dv-problem' : undefined}>{t('nightCell', { count: l.nightPages, pct: format.number(Math.round(l.nightShare * 100)) })}</Td>
                    <Td numeric>{durationText(t, mttaOf.get(l.userId) ?? null)}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </Card>
      </div>
      <p className="dv-sub">{t('tz', { zone, from: hhmm(NIGHT.fromMinuteOfDay), to: hhmm(NIGHT.toMinuteOfDay) })}</p>
    </>
  );
}

/** I2. `source` and `now` are explicit parameters: tests bring a fake and a clock. */
export function AnalyticsView({ source, now = Date.now }: { source: AnalyticsSource; now?: () => number }) {
  const t = messages.useT();
  const { company } = useSession();
  const zone = company?.timezone ?? 'UTC';
  const [days, setDays] = useState<PeriodDays>(30);
  const [clock] = useState(() => now());
  const period = useMemo(() => ({ fromMs: clock - days * DAY, toMs: clock }), [clock, days]);
  const query = useQuery({
    queryKey: queryKey({ orgId: company?.id ?? '', envId: null }, 'analytics', 'records', days),
    queryFn: ({ signal }) => source.load({ fromMs: period.fromMs - days * DAY, toMs: period.toMs }, signal),
    retry: retryOnce,
  });
  const computed = useMemo<{ result: Analytics; records: AnalyticsRecords } | 'unreadable' | null>(() => {
    if (query.data === undefined) return null;
    try {
      const result = computeAnalytics({
        incidents: query.data.incidents, alerts: query.data.alerts, pages: query.data.pages ?? [],
        period, previous: { kind: 'same_length' }, timeZone: zone, night: NIGHT, noisy: NOISY, maintenanceIncidents: MAINTENANCE_INCIDENTS,
      });
      return { result, records: query.data };
    } catch {
      return 'unreadable';
    }
  }, [query.data, period, zone]);

  const texts = { loading: t('loading'), errorTitle: t('errorTitle'), errorText: t('errorText'), retry: t('retry') };
  const state = QueryState({ query, texts });
  let body;
  if (state !== null) body = state;
  else if (computed === 'unreadable' || computed === null) body = <p className="dv-quiet" role="alert">{t('errorText')}</p>;
  else if (computed.result.count.current === 0 && computed.result.onCallLoad.length === 0 && computed.result.suppressedAlerts === 0) {
    body = <EmptyState icon={<ChartBar size={30} />} titleLevel={2} title={t('emptyTitle')} description={t('emptyText')} />;
  } else body = <Report result={computed.result} records={computed.records} zone={zone} />;

  return (
    <div className="dv-page">
      <div className="dv-head">
        <h1 className="dv-title">{t('title')}</h1>
        <Segmented
          className="dv-push"
          label={t('period')}
          value={String(days) as `${PeriodDays}`}
          onChange={(v) => { setDays(Number(v) as PeriodDays); }}
          options={[{ value: '7', label: t('p7') }, { value: '30', label: t('p30') }, { value: '90', label: t('p90') }]}
        />
      </div>
      <div aria-live="polite">{body}</div>
    </div>
  );
}

export default function AnalyticsPage() {
  const api = useApi();
  const loadDemo = import.meta.env.DEV && import.meta.env.MODE === 'demo' ? () => import('./fake').then((m) => m.createFakeAnalyticsSource()) : null;
  const source = useDemoOrHttp<AnalyticsSource>(() => createHttpAnalyticsSource(api), loadDemo, [api]);
  if (source === null) return null;
  return <AnalyticsView source={source} />;
}
