import { Buildings } from '@phosphor-icons/react/dist/ssr/Buildings';
import { useState } from 'react';
import { Button } from '@dozor/ui/button';
import { EmptyState } from '@dozor/ui/empty-state';
import { KpiCard } from '@dozor/ui/kpi-card';
import { Segmented } from '@dozor/ui/segmented';
import { Table, Td, Th } from '@dozor/ui/table';
import { Tag } from '@dozor/ui/tag';
import { useCompanies } from '../api/queries';
import type { CompanySummary, PlatformTotals, RegionFilter } from '../api/types';
import { useI18n } from '../i18n/I18n';
import { deliveriesByChannel, percents, roundRate, runsPerMinute, sum } from './format';
import { useLabel } from './labels';
import { Loading, QueryError } from './QueryError';

/** One status cell: a suspicion flag wins over the state; healthy is grey and quiet, only a problem uses the accent. */
function StatusCell({ company }: { company: CompanySummary }) {
  const { t } = useI18n();
  if (company.flags.length > 0) {
    return (
      <span className="adm-flag">
        {company.flags.map((f) => (
          <span key={f}>{t(`companies.flag.${f}`)}</span>
        ))}
      </span>
    );
  }
  return <span className={`adm-state adm-state-${company.state}`}>{t(`companies.state.${company.state}`)}</span>;
}

function Row({ company }: { company: CompanySummary }) {
  const { t, number } = useI18n();
  const n = (value: number | null): string => (value === null ? t('common.none') : number(value));
  return (
    <tr>
      <Td>
        <div>
          {company.name}
          {company.deleting === true && (
            <Tag variant="outline" className="adm-tag-gap">
              {t('companies.deleting')}
            </Tag>
          )}
        </div>
        {company.slug !== '' && <div className="adm-muted adm-small">{company.slug}</div>}
      </Td>
      <Td numeric>{n(company.members)}</Td>
      <Td>{company.region === null ? t('common.none') : t(`companies.region.${company.region}`)}</Td>
      <Td numeric>{n(company.checks)}</Td>
      <Td numeric>{n(company.incidents)}</Td>
      <Td>
        <StatusCell company={company} />
        {company.inactiveDays !== null && (
          <div className="adm-muted adm-small">{t('companies.inactiveDays', { days: number(company.inactiveDays) })}</div>
        )}
      </Td>
    </tr>
  );
}

/** The four Q5 numbers. The server filters the totals by region. */
export function Kpis({ totals }: { totals: PlatformTotals }) {
  const { t, number } = useI18n();
  const label = useLabel();
  const n = (value: number | null): string => (value === null ? t('common.none') : number(value));

  const newSub =
    totals.companiesNew !== null && totals.newDays !== null ? t('companies.kpi.newSub', { count: number(totals.companiesNew), days: totals.newDays }) : undefined;

  // Which "active" Q5 means is an open product question: the server gives both measures, the panel shows both.
  const activeLabel = totals.activeDays === null ? t('companies.kpi.activeAny') : t('companies.kpi.active', { days: totals.activeDays });

  const deliveries = totals.deliveries;
  const channelShares = deliveries === null ? null : percents(deliveriesByChannel(deliveries));
  const deliveriesLabel = totals.deliveriesHours === null ? t('companies.kpi.alertsAny') : t('companies.kpi.alerts', { hours: totals.deliveriesHours });

  const load = totals.load;
  const regionShares = load === null ? null : percents(load.map((l) => ({ key: l.region, value: l.runsPerMinute })));

  return (
    <div className="adm-kpis">
      <KpiCard label={t('companies.kpi.companies')} value={n(totals.companies)} sub={newSub} />
      <KpiCard
        label={activeLabel}
        value={`${n(totals.activeBySessions)} · ${n(totals.activeByChanges)}`}
        sub={t('companies.kpi.activeSub')}
      />
      <KpiCard
        label={deliveriesLabel}
        value={deliveries === null ? t('common.none') : number(sum(deliveries.map((d) => d.deliveries)))}
        sub={channelShares?.map((s) => `${label('channel.', s.key)} ${String(s.percent)}%`).join(' · ')}
      />
      <KpiCard
        label={t('companies.kpi.checks')}
        value={load === null ? t('common.none') : number(roundRate(runsPerMinute(load)))}
        sub={regionShares?.map((s) => `${label('companies.region.', s.key)} ${String(s.percent)}%`).join(' · ')}
      />
    </div>
  );
}

export function CompaniesPage() {
  const { t } = useI18n();
  const [region, setRegion] = useState<RegionFilter>('all');
  const query = useCompanies(region);
  const pages = query.data?.pages;
  const first = pages?.[0];
  // Pages follow each other by cursor; a row that came twice is shown once.
  const seen = new Set<string>();
  const companies: CompanySummary[] = [];
  for (const company of (pages ?? []).flatMap((page) => page.companies)) {
    if (seen.has(company.id)) continue;
    seen.add(company.id);
    companies.push(company);
  }
  const windowDays = first?.windowDays ?? null;

  return (
    <>
      <div className="adm-head">
        <h1 className="adm-title">{t('companies.title')}</h1>
        <Segmented<RegionFilter>
          label={t('companies.region')}
          value={region}
          onChange={setRegion}
          options={[
            { value: 'all', label: t('companies.region.all') },
            { value: 'ru', label: t('companies.region.ru') },
            { value: 'eu', label: t('companies.region.eu') },
          ]}
        />
      </div>
      {query.isError && (
        <QueryError error={query.error} onRetry={() => void (query.isFetchNextPageError ? query.fetchNextPage() : query.refetch())} />
      )}
      {query.isPending && <Loading />}
      {first !== undefined && (
        <>
          <Kpis totals={first.totals} />
          {region !== 'all' && <p className="adm-muted adm-small">{t('companies.kpi.platformWide')}</p>}
          {companies.length === 0 ? (
            <EmptyState icon={<Buildings size={28} />} title={t('companies.empty.title')} description={t('companies.empty.text')} />
          ) : (
            <Table caption={t('companies.caption')}>
              <thead>
                <tr>
                  <Th>{t('companies.col.company')}</Th>
                  <Th numeric>{t('companies.col.members')}</Th>
                  <Th>{t('companies.col.region')}</Th>
                  <Th numeric>{t('companies.col.checks')}</Th>
                  <Th numeric>{windowDays === null ? t('companies.col.incidentsAny') : t('companies.col.incidents', { days: windowDays })}</Th>
                  <Th>{t('companies.col.status')}</Th>
                </tr>
              </thead>
              <tbody>
                {companies.map((company) => (
                  <Row key={company.id} company={company} />
                ))}
              </tbody>
            </Table>
          )}
          {query.hasNextPage && (
            <div>
              <Button loading={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
                {t('common.more')}
              </Button>
            </div>
          )}
          <p className="adm-muted adm-small">{t('companies.privacy')}</p>
        </>
      )}
    </>
  );
}
