import { ArrowClockwise } from '@phosphor-icons/react/dist/ssr/ArrowClockwise';
import { Button } from '@dozor/ui/button';
import { Table, Td, Th } from '@dozor/ui/table';
import { useRegions } from '../api/queries';
import type { RegionStatus } from '../api/types';
import { useI18n } from '../i18n/I18n';
import { roundRate } from './format';
import { useLabel } from './labels';
import { Loading, QueryError } from './QueryError';

function RegionSection({ row }: { row: RegionStatus }) {
  const { t, dateTime, number } = useI18n();
  const label = useLabel();
  const region = label('companies.region.', row.region);
  const none = t('common.none');
  const id = 'adm-region-' + row.region;
  return (
    <section aria-labelledby={id} className="adm-section">
      <h2 id={id} className="adm-subtitle">{region}</h2>
      <p>{t('regions.load', { checks: number(row.checks), rate: number(roundRate(row.runsPerMinute)) })}</p>
      {row.probes === null || row.probes.length === 0 ? (
        <p className="adm-muted">{t(row.probes === null ? 'regions.unavailable' : 'regions.noProbes')}</p>
      ) : (
        <Table caption={t('regions.nodes', { region })}>
          <thead>
            <tr>
              <Th>{t('regions.node')}</Th>
              <Th>{t('regions.state')}</Th>
              <Th>{t('regions.seen')}</Th>
              <Th>{t('regions.version')}</Th>
              <Th numeric>{t('regions.running')}</Th>
              <Th numeric>{t('regions.lag')}</Th>
            </tr>
          </thead>
          <tbody>
            {row.probes.map((probe) => (
              <tr key={probe.name}>
                <Td>{probe.name}</Td>
                <Td>{t(`health.state.${probe.state}`)}</Td>
                <Td>{probe.lastSeenAt === null ? none : dateTime(probe.lastSeenAt)}</Td>
                <Td>{probe.version ?? none}</Td>
                <Td numeric>{probe.checksRunning === null ? none : number(probe.checksRunning)}</Td>
                <Td numeric>{probe.queueLagMs === null ? none : number(probe.queueLagMs)}</Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </section>
  );
}

export function RegionsPage() {
  const { t, dateTime } = useI18n();
  const query = useRegions();
  return (
    <>
      <div className="adm-head">
        <h1 className="adm-title">{t('nav.regions')}</h1>
        <Button className="adm-push" icon={<ArrowClockwise size={16} />} loading={query.isFetching} onClick={() => void query.refetch()}>
          {t('common.refresh')}
        </Button>
      </div>
      {query.isError && <QueryError error={query.error} onRetry={() => void query.refetch()} />}
      {query.isPending && <Loading />}
      {query.isSuccess && (
        <>
          {query.data.checkedAt !== null && <p className="adm-muted">{t('regions.checked', { time: dateTime(query.data.checkedAt) })}</p>}
          {query.data.items.length === 0 && <p className="adm-muted">{t('regions.empty')}</p>}
          {query.data.items.map((row) => <RegionSection key={row.region} row={row} />)}
        </>
      )}
    </>
  );
}
