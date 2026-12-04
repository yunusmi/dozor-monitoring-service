import { can } from '@dozor/core/config';
import type { BurnAlert, Forecast } from '@dozor/core/slo';
import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Card } from '@dozor/ui/card';
import { EmptyState } from '@dozor/ui/empty-state';
import { KpiCard } from '@dozor/ui/kpi-card';
import { Tag } from '@dozor/ui/tag';
import { Fire } from '@phosphor-icons/react/dist/ssr/Fire';
import { PencilSimple } from '@phosphor-icons/react/dist/ssr/PencilSimple';
import { Plus } from '@phosphor-icons/react/dist/ssr/Plus';
import { Target } from '@phosphor-icons/react/dist/ssr/Target';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { queryKey, useApi, useFormat, useSession } from '../../app/public';
import { BudgetChart } from './BudgetChart';
import { SloDialog } from './SloDialog';
import { buildDetail, rowLeftShare, rowSliPercent, rowVerdict, type SloDetail } from './model';
import { messages, type MessageKey } from './messages';
import { QueryState, retryOnce, useDemoOrHttp } from './shared';
import { createHttpSloSource, type SloRow, type SloSource } from './source';
import './slo.css';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

type T = ReturnType<typeof messages.useT>;

/** Writes: engineer and up AND an unrestricted scope (rbac `slo.manage` reaches the whole company). Unknown role: no. */
export function canManageSlo(role: string | undefined, unrestrictedScope: boolean | undefined): boolean {
  return role !== undefined && can({ role, envScope: unrestrictedScope === true ? null : [] }, 'slo.manage');
}

function spanText(t: T, ms: number): string {
  if (ms >= DAY) return t('durationDays', { count: Math.floor(ms / DAY) });
  if (ms >= HOUR) return t('durationHours', { count: Math.floor(ms / HOUR) });
  return t('durationMinutes', { count: Math.max(1, Math.ceil(ms / 60_000)) });
}

function windowText(t: T, ms: number): string {
  return ms % DAY === 0 ? t('windowDays', { count: ms / DAY }) : t('windowHours', { count: Math.round(ms / HOUR) });
}

function forecastText(t: T, f: Forecast, nowMs: number): string {
  switch (f.status) {
    case 'no_data': return t('forecastUnknown');
    case 'will_not_exhaust': return t('forecastNever');
    case 'exhausted': return t('forecastNow');
    case 'at': return t('forecastAt', { days: spanText(t, f.atMs - nowMs) });
  }
}

function alertState(t: T, a: BurnAlert, rate: string): string {
  if (!a.reachable) return t('alertUnreachable');
  if (a.sample === 'no_data') return t('alertNoData');
  if (a.sample === 'insufficient') return `${t('alertFew')} · ${t('alertRate', { rate })}`;
  return a.firing ? `${t('alertFiring')} · ${t('alertRate', { rate })}` : t('alertRate', { rate });
}

function List({ rows, selected, onSelect, onAdd, mayManage }: { rows: readonly SloRow[]; selected: string | null; onSelect: (id: string) => void; onAdd: () => void; mayManage: boolean }) {
  const t = messages.useT();
  const format = useFormat();
  return (
    <section className="slo-list" aria-labelledby="slo-list-title">
      <div className="slo-list-head">
        <h1 id="slo-list-title" className="dv-title">{t('title')}</h1>
        {mayManage && <Button variant="primary" className="dv-push" icon={<Plus size={16} aria-hidden="true" />} onClick={onAdd}>{t('add')}</Button>}
      </div>
      <ul className="slo-items" aria-label={t('listLabel')}>
        {rows.map((row) => {
          const verdict = rowVerdict(row);
          const share = rowLeftShare(row);
          const left = share === null ? null : share * 100;
          const sli = rowSliPercent(row);
          const problem = verdict === 'warning' || verdict === 'exhausted';
          return (
            <li key={row.id}>
              <button type="button" className={`slo-item${problem ? ' slo-item-problem' : ''}`} aria-current={selected === row.id ? 'true' : undefined} onClick={() => { onSelect(row.id); }}>
                <span className="slo-item-top">
                  <span className="slo-item-name">{row.name}</span>
                  <span className="slo-item-target">{t('target', { target: `${format.number(row.target, { maximumFractionDigits: 3 })}%` })}</span>
                </span>
                <span className="dv-bar-track" role="img" aria-label={left === null ? t('leftUnknown') : t('barLabel', { pct: format.number(Math.round(left)) })}>
                  <span className={`dv-bar-fill${problem ? ' dv-bar-fill-problem' : ''}`} style={{ width: `${String(left ?? 0)}%` }} />
                </span>
                <span className="slo-item-bottom">
                  <span className="dv-num">{sli === null ? '' : `${format.number(sli, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%`}</span>
                  <span className={`slo-item-left${problem ? ' dv-problem' : ''}`}>
                    {verdict === 'unknown' ? t('leftUnknown') : verdict === 'exhausted' ? t('exhausted') : t('left', { pct: format.number(Math.round(left ?? 0)) })}
                  </span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function Detail({ row, source, mayManage, onEdit }: { row: SloRow; source: SloSource; mayManage: boolean; onEdit: () => void }) {
  const t = messages.useT();
  const format = useFormat();
  const { company } = useSession();
  const series = useQuery({
    queryKey: queryKey({ orgId: company?.id ?? '', envId: null }, 'slo', 'series', row.id),
    queryFn: ({ signal }) => source.series(row.id, signal),
    retry: retryOnce,
  });
  const result = useMemo<{ detail: SloDetail; nowMs: number } | 'unreadable' | null>(() => {
    if (series.data === undefined) return null;
    try { return { detail: buildDetail(row, series.data), nowMs: series.data.nowMs }; } catch { return 'unreadable'; }
  }, [row, series.data]);

  const texts = { loading: t('detailLoading'), errorTitle: t('detailNoSeries'), errorText: '', retry: t('retry') };
  const kind = row.sli.kind === 'latency' ? t('kindLatency', { ms: row.sli.thresholdMs ?? 0 }) : t('kindAvailability');
  const header = (
    <header className="slo-detail-head">
      <div>
        <h2 className="dv-title slo-detail-title">{row.name}</h2>
        <p className="dv-sub">{t('description', { target: format.number(row.target, { maximumFractionDigits: 3 }), days: row.windowDays, kind })}</p>
      </div>
      {mayManage && <Button variant="ghost" className="dv-push" icon={<PencilSimple size={16} aria-hidden="true" />} onClick={onEdit}>{t('edit')}</Button>}
    </header>
  );
  if (result === null) return <div className="dv-page">{header}{<QueryState query={series} texts={texts} />}</div>;
  if (result === 'unreadable') return <div className="dv-page">{header}<p className="dv-quiet" role="alert">{t('detailUnreadable')}</p></div>;

  const { detail, nowMs } = result;
  const b = detail.budget;
  const problem = b.status === 'ok' && b.verdict !== 'normal';
  const min = (ms: number): string => format.number(Math.round(ms / 60_000));
  const rate = (r: number): string => format.number(r, { maximumFractionDigits: 1 });
  const burning = detail.rate1h !== null && detail.rate1h > 1;
  const nowShare = (): string => {
    if (b.status !== 'ok') return t('noData');
    return `${format.number(Math.round(b.leftShare * 100))}%`;
  };

  return (
    <div className="dv-page">
      {header}
      <div className="dv-kpis">
        <KpiCard label={t('kpiNow')} value={detail.sli === null ? t('noData') : `${format.number(detail.sli, { minimumFractionDigits: 2, maximumFractionDigits: 3 })}%`} sub={t('kpiNowSub', { target: format.number(row.target, { maximumFractionDigits: 3 }) })} tone={problem ? 'problem' : 'neutral'} />
        <KpiCard
          label={t('kpiBudget')}
          value={nowShare()}
          sub={b.status !== 'ok' ? undefined : b.overMs > 0 ? t('kpiBudgetOver', { over: min(b.overMs), total: min(b.budgetMs) }) : t('kpiBudgetSub', { left: min(b.leftMs), total: min(b.budgetMs) })}
          tone={problem ? 'problem' : 'neutral'}
        />
        <KpiCard label={t('kpiBurn')} value={detail.rate1h === null ? t('noData') : `×${rate(detail.rate1h)}`} sub={t('kpiBurnSub')} tone={burning ? 'problem' : 'neutral'} />
        <KpiCard label={t('kpiForecast')} value={forecastText(t, detail.forecast, nowMs)} sub={t('forecastSub')} tone={detail.forecast.status === 'at' || detail.forecast.status === 'exhausted' ? 'problem' : 'neutral'} />
      </div>
      <Card kicker={t('chartTitle')} className="slo-chart-card">
        <div className="dv-chart-head">
          <span className="dv-sub">{t('chartWindow', { days: row.windowDays })}</span>
          <span className="dv-legend">
            <span className="dv-legend-item"><span className={`dv-swatch ${problem ? 'dv-swatch-accent' : 'dv-swatch-neutral'}`} aria-hidden="true" />{t('legendLeft')}</span>
            <span className="dv-legend-item"><span className="dv-swatch dv-swatch-dash" aria-hidden="true" />{t('legendIdeal')}</span>
          </span>
        </div>
        <BudgetChart problem={problem} points={detail.points} windowStartMs={detail.windowStartMs} windowMs={detail.windowMs} windowDays={row.windowDays} />
      </Card>
      <div className="slo-bottom">
        {burning && detail.rate1h !== null && (
          <Banner
            tone="problem"
            icon={<Fire size={20} />}
            title={t('burnBannerTitle', { rate: rate(detail.rate1h) })}
          >
            {detail.forecast.status === 'at' ? t('burnBannerText', { when: forecastText(t, detail.forecast, nowMs) }) : detail.forecast.status === 'exhausted' ? t('burnBannerTextNow') : t('burnBannerTextLater')}
          </Banner>
        )}
        <Card kicker={t('alertsTitle')}>
          <ul className="slo-alerts" aria-label={t('alertsLabel')}>
            {detail.alerts.map((a) => (
              <li key={a.ruleId} className="slo-alert">
                <span className="slo-alert-rule">{t('alertRule', { factor: a.factor, window: windowText(t, a.windowMs) })}</span>
                <Tag variant={a.firing ? 'accent' : 'neutral'}>{a.severity === 'critical' ? t('sevCritical') : t('sevWarning')}</Tag>
                <span className={`slo-alert-state${a.firing ? ' dv-problem' : ''}`}>{alertState(t, a, a.rate === null ? '' : rate(a.rate))}</span>
              </li>
            ))}
          </ul>
        </Card>
      </div>
    </div>
  );
}

/** N1. `source` is the explicit parameter of the API (tests and demo bring a fake). */
export function SloView({ source }: { source: SloSource }) {
  const t = messages.useT();
  const client = useQueryClient();
  const { company } = useSession();
  const mayManage = canManageSlo(company?.role, company?.unrestrictedScope);
  const key = queryKey({ orgId: company?.id ?? '', envId: null }, 'slo', 'list');
  const list = useQuery({ queryKey: key, queryFn: ({ signal }) => source.list(signal), retry: retryOnce });
  const [picked, setPicked] = useState<string | null>(null);
  const [dialog, setDialog] = useState<'create' | 'edit' | null>(null);
  const [notice, setNotice] = useState('');

  const rows = list.data ?? [];
  const selected = rows.find((r) => r.id === picked) ?? rows[0] ?? null;

  const stale = (): void => { void client.invalidateQueries({ queryKey: key }); void client.invalidateQueries({ queryKey: queryKey({ orgId: company?.id ?? '', envId: null }, 'slo', 'series') }); };
  const texts = { loading: t('loading'), errorTitle: t('errorTitle'), errorText: t('errorText'), retry: t('retry') };

  const state = QueryState({ query: list, texts });
  const add = (): void => { setDialog('create'); };
  const done = (name: string): void => { setDialog(null); setNotice(t('saved', { name })); stale(); };
  const dialogEl = dialog === null ? null : (
    <SloDialog source={source} existing={dialog === 'edit' ? selected : null} onStale={stale} onClose={() => { setDialog(null); }} onDone={done} />
  );

  let content;
  if (state !== null) content = <div className="dv-page"><h1 className="dv-title">{t('title')}</h1>{state}</div>;
  else if (rows.length === 0) {
    content = (
      <div className="dv-page">
        <h1 className="dv-title">{t('title')}</h1>
        <EmptyState
          icon={<Target size={30} />}
          titleLevel={2}
          title={t('emptyTitle')}
          description={mayManage ? t('emptyText') : `${t('emptyText')} ${t('emptyViewer')}`}
          {...(mayManage ? { action: <Button variant="secondary" onClick={add}>{t('emptyCta')}</Button> } : {})}
        />
      </div>
    );
  } else {
    content = (
      <div className="slo-page">
        <List rows={rows} selected={selected?.id ?? null} onSelect={setPicked} onAdd={add} mayManage={mayManage} />
        <div className="slo-detail">
          {selected === null ? <p className="dv-quiet">{t('select')}</p> : <Detail key={selected.id} row={selected} source={source} mayManage={mayManage} onEdit={() => { setDialog('edit'); }} />}
        </div>
      </div>
    );
  }

  // the notice region is one element in every branch, so a save made from the empty state is still announced after the list appears
  return (
    <>
      <p role="status" className="dz-sr-only slo-notice">{notice}</p>
      {content}
      {dialogEl}
    </>
  );
}

export default function SloPage() {
  const api = useApi();
  const loadDemo = import.meta.env.DEV && import.meta.env.MODE === 'demo' ? () => import('./fake').then((m) => m.createFakeSloSource(m.SAMPLE_SLOS)) : null;
  const source = useDemoOrHttp<SloSource>(() => createHttpSloSource(api), loadDemo, [api]);
  if (source === null) return null;
  return <SloView source={source} />;
}

export type { MessageKey };
