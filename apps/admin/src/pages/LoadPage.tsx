import { ChartBar } from '@phosphor-icons/react/dist/ssr/ChartBar';
import { ArrowClockwise } from '@phosphor-icons/react/dist/ssr/ArrowClockwise';
import { Button } from '@dozor/ui/button';
import { EmptyState } from '@dozor/ui/empty-state';
import { KpiCard } from '@dozor/ui/kpi-card';
import { Table, Td, Th } from '@dozor/ui/table';
import { useTotals } from '../api/queries';
import type { DeliveryCount, PlatformTotals, RegionLoad } from '../api/types';
import { useI18n } from '../i18n/I18n';
import { percents, roundRate, runsPerMinute, sum } from './format';
import { useLabel } from './labels';
import { Loading, QueryError } from './QueryError';

function RegionTable({ load }: { load: readonly RegionLoad[] }) {
  const { t, number } = useI18n();
  const label = useLabel();
  const shares = percents(load.map((l) => ({ key: l.region, value: l.runsPerMinute })));
  return (
    <Table caption={t('load.regions.caption')}>
      <thead>
        <tr>
          <Th>{t('load.col.region')}</Th>
          <Th numeric>{t('load.col.checks')}</Th>
          <Th numeric>{t('load.col.rate')}</Th>
          <Th numeric>{t('load.col.share')}</Th>
        </tr>
      </thead>
      <tbody>
        {load.map((row, index) => {
          const share = shares?.[index];
          return (
            <tr key={`${row.region}/${String(index)}`}>
              <Td>{label('companies.region.', row.region)}</Td>
              <Td numeric>{number(row.checks)}</Td>
              <Td numeric>{number(roundRate(row.runsPerMinute))}</Td>
              <Td numeric>{share === undefined ? t('common.none') : `${String(share.percent)}%`}</Td>
            </tr>
          );
        })}
      </tbody>
    </Table>
  );
}

function DeliveryTable({ rows, hours }: { rows: readonly DeliveryCount[]; hours: number | null }) {
  const { t, number } = useI18n();
  const label = useLabel();
  return (
    <Table caption={hours === null ? t('load.deliveries.captionAny') : t('load.deliveries.caption', { hours })}>
      <thead>
        <tr>
          <Th>{t('load.col.channel')}</Th>
          <Th>{t('load.col.status')}</Th>
          <Th numeric>{t('load.col.deliveries')}</Th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row, index) => (
          <tr key={`${row.channel}/${row.status}/${String(index)}`}>
            <Td>{label('channel.', row.channel)}</Td>
            <Td>{label('delivery.status.', row.status)}</Td>
            <Td numeric>{number(row.deliveries)}</Td>
          </tr>
        ))}
      </tbody>
    </Table>
  );
}

function Totals({ totals }: { totals: PlatformTotals }) {
  const { t, number } = useI18n();
  const { load, deliveries } = totals;
  return (
    <>
      <div className="adm-kpis">
        <KpiCard label={t('load.kpi.rate')} value={load === null ? t('common.none') : number(roundRate(runsPerMinute(load)))} sub={t('load.kpi.rateSub')} />
        <KpiCard label={t('load.kpi.checks')} value={load === null ? t('common.none') : number(sum(load.map((l) => l.checks)))} />
        <KpiCard
          label={totals.deliveriesHours === null ? t('companies.kpi.alertsAny') : t('companies.kpi.alerts', { hours: totals.deliveriesHours })}
          value={deliveries === null ? t('common.none') : number(sum(deliveries.map((d) => d.deliveries)))}
        />
        <KpiCard label={t('load.kpi.regions')} value={load === null ? t('common.none') : number(load.length)} />
      </div>

      <section aria-labelledby="adm-load-regions" className="adm-section">
        <h2 id="adm-load-regions" className="adm-subtitle">
          {t('load.regions.title')}
        </h2>
        {load === null ? (
          <p className="adm-muted">{t('load.unreadable')}</p>
        ) : load.length === 0 ? (
          <EmptyState icon={<ChartBar size={28} />} title={t('load.regions.empty.title')} description={t('load.regions.empty.text')} />
        ) : (
          <RegionTable load={load} />
        )}
      </section>

      <section aria-labelledby="adm-load-deliveries" className="adm-section">
        <h2 id="adm-load-deliveries" className="adm-subtitle">
          {t('load.deliveries.title')}
        </h2>
        {deliveries === null ? (
          <p className="adm-muted">{t('load.unreadable')}</p>
        ) : deliveries.length === 0 ? (
          <p className="adm-muted">{t('load.deliveries.empty')}</p>
        ) : (
          <DeliveryTable rows={deliveries} hours={totals.deliveriesHours} />
        )}
      </section>
    </>
  );
}

/** "Нагрузка": planned check runs per region and alert deliveries, from the platform totals of GET /companies. */
export function LoadPage() {
  const { t } = useI18n();
  const query = useTotals();
  return (
    <>
      <div className="adm-head">
        <h1 className="adm-title">{t('load.title')}</h1>
        <Button className="adm-push" icon={<ArrowClockwise size={16} />} loading={query.isFetching} onClick={() => void query.refetch()}>
          {t('common.refresh')}
        </Button>
      </div>
      {query.isError && <QueryError error={query.error} onRetry={() => void query.refetch()} />}
      {query.isPending && <Loading />}
      {query.data !== undefined && !query.isError && <Totals totals={query.data} />}
    </>
  );
}
