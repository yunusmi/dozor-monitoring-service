import { Banner } from '@dozor/ui/banner';
import { Button, IconButton } from '@dozor/ui/button';
import { KpiCard } from '@dozor/ui/kpi-card';
import { StatusDot } from '@dozor/ui/status-dot';
import { Table, Td, Th } from '@dozor/ui/table';
import { Tag } from '@dozor/ui/tag';
import { UptimeBars } from '@dozor/ui/uptime-bars';
import { MagnifyingGlass } from '@phosphor-icons/react/dist/ssr/MagnifyingGlass';
import { Plus } from '@phosphor-icons/react/dist/ssr/Plus';
import { Link } from '@tanstack/react-router';
import { useEffect, useMemo, useState } from 'react';
import { ErrorScreen, hasRole, isApiError, ListEmpty, OfflineBanner, useApi, useFormat, useLayout, useOnline, useOpenPalette, useSession } from '../../app/public';
import { DozorNotices } from '../states/DozorNotices';
import { createHttpNoticeSource, INTERIM_NOTICE_PARAMS, type NoticeSource } from '../states/notices';
import { messages } from './messages';
import { countDays, dotOf, floorPct, kindLabel, pairDays, primaryIncident, sortServices, STATE_LABEL, whereParts, type WherePart } from './present';
import { createHttpOverviewSource, type OverviewIncident, type OverviewService, type OverviewSource } from './source';
import { useOverview } from './useOverview';
import './overview.css';

type T = ReturnType<typeof messages.useT>;

function duration(t: T, startedAt: string, now: number): string {
  const minutes = Math.max(0, Math.floor((now - Date.parse(startedAt)) / 60_000));
  if (minutes < 1) return t('durLess');
  if (minutes < 60) return t('durMin', { minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t('durHour', { hours, minutes: minutes % 60 });
  return t('durDay', { days: Math.floor(hours / 24), hours: hours % 24 });
}

function mtta(t: T, seconds: number | null): string {
  if (seconds === null) return t('openSubNone');
  const s = Math.round(seconds);
  const minutes = Math.floor(s / 60);
  let value: string;
  if (minutes >= 60) value = t('mttaHours', { hours: Math.floor(minutes / 60), minutes: minutes % 60 });
  else if (minutes === 0) value = t('mttaSec', { seconds: s });
  else value = s % 60 === 0 ? t('mttaMin', { minutes }) : t('mttaMinSec', { minutes, seconds: s % 60 });
  return t('openSub', { value });
}

function useUptimeText() {
  const f = useFormat();
  const t = messages.useT();
  return (pct: number | null): string => {
    if (pct === null) return t('noValue');
    const v = floorPct(pct);
    return `${f.number(v, { minimumFractionDigits: Number.isInteger(v) ? 0 : 2, maximumFractionDigits: 2 })}%`;
  };
}

function IncidentBanner({ incidents, total, now, narrow }: { incidents: readonly OverviewIncident[]; total: number; now: number; narrow: boolean }) {
  const t = messages.useT();
  const main = primaryIncident(incidents);
  if (main === null) return null;
  const length = duration(t, main.startedAt, now);
  const parts = [
    narrow ? null : t('bannerMeta', { number: main.number, duration: length }),
    main.cause === null ? null : t('bannerCause', { cause: main.cause.name }),
    main.status === 'acknowledged' ? (main.ackedByName === null ? t('bannerAckedNoName') : t('bannerAcked', { name: main.ackedByName })) : t('bannerNotAcked'),
  ].filter((p): p is string => p !== null);
  // the server counts every open incident; the list it sends may be capped
  const more = Math.max(total, incidents.length) - 1;
  // the action opens the incident by its uuid, the id GET /incidents/{id} reads; INC-N is only its name on screen (T-375 D13)
  return (
    <Banner
      tone="problem"
      icon={<StatusDot status="problem" pulse label={t('stateCritical')} />}
      title={narrow ? <><span className="overview-kicker">{t('bannerKicker', { duration: length })}</span><span className="overview-banner-title">{main.title}</span></> : main.title}
      action={<Link to="/incidents/$incidentId" params={{ incidentId: main.id }} className="dz-btn dz-btn-secondary overview-open">{narrow ? t('openIncidentNumber', { number: main.number }) : t('openIncident')}</Link>}
    >
      {parts.join(' · ')}
      {more > 0 && <> · <Link to="/incidents" className="overview-more">{t('bannerMore', { count: more })}</Link></>}
    </Banner>
  );
}

function whereText(t: T, parts: readonly WherePart[]): string | null {
  if (parts.length === 0) return null;
  return parts.map((p) => (p.kind === 'agent' ? t('whereAgent', { name: p.name }) : p.kind === 'agents' ? t('whereAgents', { count: p.count }) : t('whereRegions', { count: p.count }))).join(' · ');
}

function NameCell({ s, t }: { s: OverviewService; t: T }) {
  const problem = s.state === 'critical' || s.state === 'warning';
  const where = whereText(t, whereParts(s));
  return (
    <span className="overview-service">
      <StatusDot status={dotOf(s.state)} label={t(STATE_LABEL[s.state])} />
      <span className="overview-service-text">
        <Link to="/services/$serviceId" params={{ serviceId: s.id }} className={problem ? 'overview-name overview-name-problem' : 'overview-name'}>{s.name}</Link>
        {where !== null && <span className="overview-where">{where}</span>}
      </span>
    </span>
  );
}

function Bars({ s, t, size }: { s: OverviewService; t: T; size: 'md' | 'lg' }) {
  const days = useMemo(() => pairDays(s.days).map((state) => ({ state })), [s.days]);
  return <UptimeBars days={days} size={size} label={t('daysLabel', { down: countDays(s.days, 'down'), degraded: countDays(s.days, 'degraded') })} />;
}

function ServiceList({ rows, layout, t }: { rows: readonly OverviewService[]; layout: 'wide' | 'rail' | 'narrow'; t: T }) {
  const uptime = useUptimeText();
  const format = useFormat();
  if (layout === 'narrow') {
    // W2: a table becomes cards
    return (
      <ul className="overview-cards" aria-label={t('servicesList')}>
        {rows.map((s) => (
          <li key={s.id} className="overview-card">
            <div className="overview-card-head">
              <NameCell s={s} t={t} />
              <span className={s.state === 'critical' ? 'overview-uptime overview-name-problem' : 'overview-uptime'}>{uptime(s.uptimePct)}</span>
            </div>
            <div className="overview-card-bars"><Bars s={s} t={t} size="md" /></div>
          </li>
        ))}
      </ul>
    );
  }
  const wide = layout === 'wide';
  return (
    <Table caption={t('servicesCaption')} className="overview-table">
      <thead>
        <tr>
          <Th>{t('colService')}</Th>
          {wide && <Th>{t('colChecks')}</Th>}
          <Th>{t('colDays')}</Th>
          {wide && <Th numeric>{t('colP95')}</Th>}
          <Th numeric>{t('colUptime')}</Th>
        </tr>
      </thead>
      <tbody>
        {rows.map((s) => (
          <tr key={s.id}>
            <Td><NameCell s={s} t={t} /></Td>
            {wide && <Td><span className="overview-kinds">{s.checkKinds.map((k) => { const key = kindLabel(k); return <Tag key={k} variant="neutral">{key === null ? k : t(key)}</Tag>; })}</span></Td>}
            <Td className="overview-bars-cell"><Bars s={s} t={t} size="lg" /></Td>
            {wide && <Td numeric>{s.p95Ms === null ? t('noValue') : t('ms', { value: format.number(Math.round(s.p95Ms)) })}</Td>}
            <Td numeric className={s.state === 'critical' ? 'overview-name-problem' : undefined}>{uptime(s.uptimePct)}</Td>
          </tr>
        ))}
      </tbody>
    </Table>
  );
}

/**
 * The screen A1 (W1 on a tablet, W2 on a phone). `source` (GET /overview) and `notices` (the signals of the X8 banners) are explicit
 * parameters of the API; `now` is injectable for tests.
 */
export function OverviewView({ source, notices, now }: { source: OverviewSource; notices: NoticeSource; now?: () => number }) {
  const t = messages.useT();
  const f = useFormat();
  const layout = useLayout();
  const { company } = useSession();
  const openPalette = useOpenPalette();
  const uptime = useUptimeText();
  const query = useOverview(source);
  const online = useOnline();
  // the duration of the incident is recomputed on every refresh of the data, not every second (no live region reads it)
  const clock = now ?? Date.now;

  const canAdd = hasRole(company?.role, 'engineer');
  const narrow = layout === 'narrow';
  const data = query.data;
  const rows = useMemo(() => (data === undefined ? [] : sortServices(data.services)), [data]);
  const retry = (): void => { void query.refetch(); };

  let body;
  if (data === undefined && query.isError && isApiError(query.error, 'forbidden')) body = <ErrorScreen kind="forbidden" />;
  else if (data === undefined && query.isError) body = <ErrorScreen kind="server" error={query.error} headingLevel={2} onRetry={retry} />;
  else if (data === undefined) body = <p role="status" className="overview-quiet dz-text-muted">{t('loading')}</p>;
  else {
    const k = data.kpis;
    body = (
      <>
        {query.isError && online && (
          <Banner tone="notice" announce="polite" title={t('staleTitle')} action={<Button variant="ghost" onClick={retry}>{t('staleRetry')}</Button>}>
            {t('staleText', { time: f.time(data.asOf) })}
          </Banner>
        )}
        <section className="overview-kpis" aria-label={t('kpiLabel')}>
          <KpiCard label={t('okLabel')} value={t('okValue', { ok: k.servicesOk, total: k.servicesTotal })} sub={t('okSub', { count: k.checksTotal })} />
          <KpiCard label={t('openLabel')} value={String(k.openIncidents)} sub={mtta(t, k.mttaSeconds)} tone={k.openIncidents > 0 ? 'problem' : 'neutral'} />
          <KpiCard label={t('sslLabel')} value={String(k.sslExpiring)} sub={t('sslSub')} />
          <KpiCard
            label={t('uptimeLabel')}
            value={uptime(k.uptime30dPct)}
            sub={k.sloTargetPct === null ? undefined : t('uptimeSub', { value: f.number(k.sloTargetPct, { maximumFractionDigits: 2 }) })}
            // below the SLO target is a problem (accent); at or above it the tile stays quiet
            tone={k.uptime30dPct !== null && k.sloTargetPct !== null && floorPct(k.uptime30dPct) < k.sloTargetPct ? 'problem' : 'neutral'}
          />
        </section>
        <IncidentBanner incidents={data.incidents} total={k.openIncidents} now={clock()} narrow={narrow} />
        <DozorNotices source={notices} now={clock} params={INTERIM_NOTICE_PARAMS} />
        {rows.length === 0 ? <ListEmpty kind="services" /> : <ServiceList rows={rows} layout={layout} t={t} />}
        {data.truncated && <p className="overview-quiet dz-text-muted">{t('truncated', { count: rows.length })}</p>}
      </>
    );
  }

  return (
    <div className="overview-page">
      <div className="overview-head">
        <h1 className={narrow ? 'dz-sr-only' : 'overview-title'}>{t('title')}</h1>
        {!narrow && (
          <div className="overview-actions">
            {layout === 'rail'
              ? <IconButton variant="ghost" icon={<MagnifyingGlass size={18} aria-hidden="true" />} label={t('search')} onClick={openPalette} />
              : <Button variant="ghost" icon={<MagnifyingGlass size={16} aria-hidden="true" />} onClick={openPalette}>{t('search')}</Button>}
            {canAdd && (
              <Link to={layout === 'wide' ? '/checks/new' : '/services/new'} className="dz-btn dz-btn-primary">
                <Plus size={16} aria-hidden="true" />{layout === 'wide' ? t('addCheck') : t('addService')}
              </Link>
            )}
          </div>
        )}
      </div>
      <OfflineBanner dataAt={data?.asOf} onRetry={retry} />
      {body}
    </div>
  );
}

/** With demo data (`vite --mode demo`, the public demo) the screen runs on the fake sources: the overview is read from the demo's services and incidents. */
function useDemoSources(): { overview: OverviewSource; notices: NoticeSource } | null {
  const demo = import.meta.env.DOZOR_DEMO_DATA;
  const { company } = useSession();
  const envIds = useMemo(() => (company?.environments ?? []).map((e) => e.id), [company]);
  const [sources, setSources] = useState<{ overview: OverviewSource; notices: NoticeSource } | null>(null);
  useEffect(() => {
    if (!demo) return;
    void Promise.all([import('./fake'), import('../states/fakeNotices')]).then(([m, n]) => {
      const sample = n.sampleNotices(Date.now(), envIds);
      setSources({ overview: m.createDemoOverviewSource(company?.environments ?? [], company?.id ?? ''), notices: n.createFakeNoticeSource(sample.agents, sample.secrets, { telegram: sample.telegram }) });
    });
  }, [demo, envIds, company]);
  return sources;
}

export default function OverviewPage() {
  const api = useApi();
  const http = useMemo(() => ({ overview: createHttpOverviewSource(api), notices: createHttpNoticeSource(api) }), [api]);
  const demo = useDemoSources();
  const demoMode = import.meta.env.DOZOR_DEMO_DATA;
  if (demoMode && demo === null) return null;
  const sources = demo ?? http;
  return <OverviewView source={sources.overview} notices={sources.notices} />;
}
