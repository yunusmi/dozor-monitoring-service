import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { EmptyState } from '@dozor/ui/empty-state';
import { ClockCounterClockwise } from '@phosphor-icons/react/dist/ssr/ClockCounterClockwise';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { Link } from '@tanstack/react-router';
import { useMemo } from 'react';
import { useFormat } from '../../app/public';
import { cutPct, mergeHistory, secondsBetween, splitDuration } from './logic';
import { messages } from './messages';
import { kindLabelKey } from './present';
import { TabState } from './states';
import type { HistoryDay, HistoryItem, HistoryState, ServicesSource } from './source';
import { useHistory } from './useServices';
// the heading row of the Deploys tab (K5) next to this one, so both tabs of S3 head their panel alike
import '../deploys/deploys.css';
import '../slo/charts.css';

type T = ReturnType<typeof messages.useT>;

const DAY_KEY = { up: 'historyDayUp', degraded: 'historyDayDegraded', down: 'historyDayDown', none: 'historyDayNone' } as const;
const ACTOR_KEY: Readonly<Record<string, 'historyActorUser' | 'historyActorToken' | 'historyActorSystem'>> = { user: 'historyActorUser', token: 'historyActorToken', system: 'historyActorSystem' };
const CHANGE_KEY: Readonly<Record<string, 'historyCheckCreated' | 'historyCheckDeleted'>> = { created: 'historyCheckCreated', deleted: 'historyCheckDeleted' };

type FieldKey = 'historyFieldConfig' | 'historyFieldInterval' | 'historyFieldTimeout' | 'historyFieldSeverity' | 'historyFieldRunFrom' | 'historyFieldEnvs' | 'historyFieldFlap' | 'historyFieldMinLocations';
/**
 * The settings of a check as the audit of the API names them (apps/api checks/view.ts `checkAudit`), in the words of the check form
 * (K1). A Map, not an object: a name from the server such as `constructor` must not find an inherited property.
 */
const FIELD_KEY: ReadonlyMap<string, FieldKey> = new Map<string, FieldKey>([
  ['config', 'historyFieldConfig'],
  ['interval_s', 'historyFieldInterval'],
  ['timeout_ms', 'historyFieldTimeout'],
  ['severity', 'historyFieldSeverity'],
  ['run_from', 'historyFieldRunFrom'],
  ['env_ids', 'historyFieldEnvs'],
  ['flap_n', 'historyFieldFlap'],
  ['flap_m', 'historyFieldFlap'],
  ['min_locations', 'historyFieldMinLocations'],
]);

/** The changed settings in words, in the order the API gives them, each once; a name this version does not know is shown as it is. */
function fieldsText(t: T, fields: readonly string[]): string {
  const labels = fields.map((f) => {
    const key = FIELD_KEY.get(f);
    return key === undefined ? f : t(key);
  });
  return [...new Set(labels)].join(', ');
}

function durationText(t: T, seconds: number): string {
  if (seconds >= 86_400) return t('durationDays', { days: Math.floor(seconds / 86_400), hours: Math.floor((seconds % 86_400) / 3600) });
  const { hours, minutes } = splitDuration(seconds);
  return hours === 0 ? t('durationMinutes', { minutes }) : t('durationHours', { hours, minutes });
}

/** The text, the quiet right column and whether the row is a problem (an incident still open). */
function describe(t: T, item: HistoryItem): { main: string; side: string; open: boolean } {
  switch (item.kind) {
    case 'incident': {
      const span = item.endedAt === null ? null : secondsBetween(item.at, item.endedAt);
      return { main: t('historyIncident', { number: item.number, title: item.title }), side: item.endedAt === null ? t('historyOpen') : span === null ? '' : durationText(t, span), open: item.endedAt === null };
    }
    case 'deploy':
      return { main: t('historyDeploy', { version: item.version, who: item.deployedBy }), side: item.source === 'ci' ? t('historySourceCi') : item.source === 'manual' ? t('historySourceManual') : '', open: false };
    case 'maintenance': {
      const span = secondsBetween(item.at, item.endedAt);
      return { main: t('historyMaintenance', { title: item.title }), side: span === null ? '' : durationText(t, span), open: false };
    }
    case 'check_change': {
      const name = item.name ?? t(kindLabelKey(item.checkKind ?? ''));
      let main: string;
      if (item.change === 'updated') main = item.fields.length === 0 ? t('historyCheckUpdated', { name }) : t('historyCheckUpdatedFields', { name, fields: fieldsText(t, item.fields) });
      else {
        const key = CHANGE_KEY[item.change];
        main = key === undefined ? t('historyCheckChanged', { name }) : t(key, { name });
      }
      const actor = ACTOR_KEY[item.actor];
      return { main, side: actor === undefined ? '' : t(actor), open: false };
    }
  }
}

/** The calendar day of an instant in the time zone of the formatters (the profile's), to say "today" the way the dates next to it read. */
const DAY_KEY_FORMAT: Intl.DateTimeFormatOptions = { year: 'numeric', month: '2-digit', day: '2-digit' };

function HeatMap({ days, t, now }: { days: readonly HistoryDay[]; t: T; now: Date }) {
  const format = useFormat();
  const count = (s: HistoryState): number => days.filter((d) => d.state === s).length;
  const today = now.toISOString().slice(0, 10);
  return (
    <div role="group" aria-label={t('historyMapLabel', { count: days.length, down: count('down'), degraded: count('degraded') })} className="svc-heat">
      {days.map((d) => {
        const date = d.partial || d.date === today ? t('historyToday') : format.date(`${d.date}T12:00:00Z`, { day: 'numeric', month: 'short', timeZone: 'UTC' });
        const day = t(DAY_KEY[d.state], { date });
        const label = d.uptime === null ? day : t('historyDayUptime', { day, value: `${format.number(cutPct(d.uptime), { maximumFractionDigits: 2 })}%` });
        return <span key={d.date} role="img" aria-label={label} title={label} className={`svc-heat-cell svc-heat-${d.state}`} />;
      })}
    </div>
  );
}

/**
 * K6 (S3 tab "История"): the day cells of the window (91 UTC days, 13 to a row as in the mockup, oldest first), the uptime of its whole
 * days, and one timeline of incidents, deploys, maintenance and check changes, newest first, read in batches ("show more").
 */
export function HistoryTab({ source, serviceId, name, envId, now }: { source: ServicesSource; serviceId: string; name: string; envId: string | null; now: Date }) {
  const t = messages.useT();
  const format = useFormat();
  const query = useHistory(source, serviceId, envId, true);
  const pages = query.data?.pages;
  const items = useMemo(() => (pages === undefined ? [] : mergeHistory(pages)), [pages]);
  const first = pages?.[0];
  // the heading of the mockup K6 ("История · gateway"), an h2 like the Deploys tab next to it; the uptime sits on its right
  const heading = <h2 className="dp-subtitle">{t('historyHeading', { name })}</h2>;
  if (first === undefined) return <div className="svc-history">{heading}<TabState query={query} loading="historyLoading" errorTitle="tabErrorTitle" /></div>;

  const { days, uptime } = first;
  const hasDays = days.some((d) => d.state !== 'none');
  if (!hasDays && items.length === 0 && !query.hasNextPage) {
    return <div className="svc-history">{heading}<EmptyState className="svc-empty" icon={<ClockCounterClockwise size={30} />} titleLevel={3} title={t('historyEmptyTitle')} description={t('historyEmptyText')} /></div>;
  }
  // the uptime is over the whole days of the window: today, still running, is not one of them
  const whole = days.filter((d) => !d.partial).length;
  const today = format.date(now, DAY_KEY_FORMAT);

  return (
    <div className="svc-history">
      <div className="dv-head">
        {heading}
        <p className="svc-uptime dv-push">
          {uptime === null || whole === 0 ? t('historyUptimeNone') : t('historyUptime', { value: `${format.number(cutPct(uptime), { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%`, count: whole })}
        </p>
      </div>
      {days.length > 0 && <HeatMap days={days} t={t} now={now} />}
      <p className="svc-legend svc-quiet">
        <span className="svc-legend-item"><span className="svc-heat-cell svc-heat-up" aria-hidden="true" />{t('historyLegendUp')}</span>
        <span className="svc-legend-item"><span className="svc-heat-cell svc-heat-degraded" aria-hidden="true" />{t('historyLegendDegraded')}</span>
        <span className="svc-legend-item"><span className="svc-heat-cell svc-heat-down" aria-hidden="true" />{t('historyLegendDown')}</span>
        <span className="svc-legend-item"><span className="svc-heat-cell svc-heat-none" aria-hidden="true" />{t('historyLegendNone')}</span>
      </p>
      {items.length === 0 && !query.hasNextPage ? (
        <p className="svc-quiet">{t('historyNoEvents')}</p>
      ) : (
        <ul className="svc-timeline" aria-label={t('historyEventsLabel')}>
          {items.map((item) => {
            const { main, side, open } = describe(t, item);
            return (
              <li key={`${item.kind}:${item.id}`} className="svc-timeline-row">
                <time className="svc-timeline-date" dateTime={item.at}>{format.date(item.at, DAY_KEY_FORMAT) === today ? t('historyToday') : format.date(item.at, { day: 'numeric', month: 'short' })}</time>
                <span className="svc-timeline-main">
                  {item.kind === 'incident' ? <Link to={`/incidents/INC-${String(item.number)}`} className="svc-timeline-link">{main}</Link> : main}
                </span>
                <span className={open ? 'svc-timeline-side svc-problem' : 'svc-timeline-side'}>{side}</span>
              </li>
            );
          })}
        </ul>
      )}
      {query.isFetchNextPageError && (
        <Banner tone="notice" icon={<Warning size={20} />} title={t('historyMoreFailed')} announce="assertive" action={<Button variant="ghost" onClick={() => { void query.fetchNextPage(); }}>{t('retry')}</Button>}>
          {t('errorText')}
        </Banner>
      )}
      {query.hasNextPage && !query.isFetchNextPageError && (
        <Button variant="secondary" className="svc-more" loading={query.isFetchingNextPage} onClick={() => { void query.fetchNextPage(); }}>{t('historyMore')}</Button>
      )}
    </div>
  );
}
