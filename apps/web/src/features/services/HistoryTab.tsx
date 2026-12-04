import { EmptyState } from '@dozor/ui/empty-state';
import { Tag } from '@dozor/ui/tag';
import { ClockCounterClockwise } from '@phosphor-icons/react/dist/ssr/ClockCounterClockwise';
import { useFormat } from '../../app/public';
import { heatCells, splitDuration } from './logic';
import { messages } from './messages';
import { TabState } from './states';
import type { HistoryEvent, HistoryState, ServicesSource } from './source';
import { useHistory } from './useServices';

const DAY_KEY = { up: 'historyDayUp', degraded: 'historyDayDegraded', down: 'historyDayDown', none: 'historyDayNone' } as const;
const KIND_KEY = { incident: 'kindIncident', degradation: 'kindDegradation', maintenance: 'kindMaintenance' } as const;

/** K6. 91 days as a heat map (7 rows, a column per week): quiet grey for a day without failures, the accent for downtime. */
export function HistoryTab({ source, serviceId, envId }: { source: ServicesSource; serviceId: string; envId: string | null }) {
  const t = messages.useT();
  const format = useFormat();
  const query = useHistory(source, serviceId, envId, true);
  if (!query.isSuccess) return <TabState query={query} loading="historyLoading" errorTitle="tabErrorTitle" />;
  const { days, incidents, uptime90d } = query.data;
  if (days.length === 0 && incidents.length === 0) {
    return <EmptyState className="svc-empty" icon={<ClockCounterClockwise size={30} />} titleLevel={3} title={t('historyEmptyTitle')} description={t('historyEmptyText')} />;
  }
  const cells = heatCells(days);
  const count = (s: HistoryState): number => days.filter((d) => d.state === s).length;
  const duration = (e: HistoryEvent): string => {
    if (e.durationS === null) return t('durationNone');
    const { hours, minutes } = splitDuration(e.durationS);
    return hours === 0 ? t('durationMinutes', { minutes }) : t('durationHours', { hours, minutes });
  };
  return (
    <div className="svc-history">
      <p className="svc-uptime">
        {uptime90d === null || days.length === 0 ? t('historyUptimeNone') : t('historyUptime', { value: `${format.number(uptime90d, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%`, count: days.length })}
      </p>
      {cells.length > 0 && (
        <div role="group" aria-label={t('historyMapLabel', { count: days.length, down: count('down'), degraded: count('degraded') })} className="svc-heat">
          {cells.map((c, i) => {
            if (c.date === null) return <span key={`pad-${i}`} className="svc-heat-pad" aria-hidden="true" />;
            const label = t(DAY_KEY[c.state], { date: format.date(`${c.date}T12:00:00Z`, { day: 'numeric', month: 'short', timeZone: 'UTC' }) });
            return <span key={c.date} role="img" aria-label={label} title={label} className={`svc-heat-cell svc-heat-${c.state}`} />;
          })}
        </div>
      )}
      <p className="svc-legend svc-quiet">
        <span className="svc-legend-item"><span className="svc-heat-cell svc-heat-up" aria-hidden="true" />{t('historyLegendUp')}</span>
        <span className="svc-legend-item"><span className="svc-heat-cell svc-heat-degraded" aria-hidden="true" />{t('historyLegendDegraded')}</span>
        <span className="svc-legend-item"><span className="svc-heat-cell svc-heat-down" aria-hidden="true" />{t('historyLegendDown')}</span>
        <span className="svc-legend-item"><span className="svc-heat-cell svc-heat-none" aria-hidden="true" />{t('historyLegendNone')}</span>
      </p>
      {incidents.length === 0 ? (
        <p className="svc-quiet">{t('historyNoEvents')}</p>
      ) : (
        <ul className="svc-list" aria-label={t('historyEventsLabel')}>
          {incidents.map((e) => (
            <li key={e.id} className="svc-list-row">
              <span className="svc-meta svc-event-date">{format.date(e.startedAt, { day: 'numeric', month: 'short' })}</span>
              <span className="svc-list-main">{e.title}</span>
              <span className="svc-list-tags">
                <Tag variant="neutral">{t(KIND_KEY[e.kind])}</Tag>
                <span className="svc-meta">{duration(e)}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
