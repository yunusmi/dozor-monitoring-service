import { Buildings } from '@phosphor-icons/react/dist/ssr/Buildings';
import { WarningCircle } from '@phosphor-icons/react/dist/ssr/WarningCircle';
import { useState } from 'react';
import { Banner } from '@dozor/ui/banner';
import { EmptyState } from '@dozor/ui/empty-state';
import { KpiCard } from '@dozor/ui/kpi-card';
import { Segmented } from '@dozor/ui/segmented';
import { Table, Td, Th } from '@dozor/ui/table';
import { useCompanies } from '../api/queries';
import type { CompaniesOverview, CompanySummary, RegionFilter } from '../api/types';
import { useI18n } from '../i18n/I18n';
import { Loading, QueryError } from './QueryError';

/** One status cell: a suspicion flag wins over the state; healthy is grey and quiet, only a problem uses the accent. */
function StatusCell({ company }: { company: CompanySummary }) {
  const { t } = useI18n();
  const flag = company.flags[0];
  if (flag !== undefined) {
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
        <div>{company.name}</div>
        {company.slug !== '' && <div className="adm-muted adm-small">{company.slug}</div>}
      </Td>
      <Td numeric>{n(company.members)}</Td>
      <Td>{company.region === null ? t('common.none') : t(`companies.region.${company.region}`)}</Td>
      <Td numeric>{n(company.checks)}</Td>
      <Td numeric>{n(company.incidents30d)}</Td>
      <Td>
        <StatusCell company={company} />
      </Td>
    </tr>
  );
}

function Kpis({ overview }: { overview: CompaniesOverview }) {
  const { t, number } = useI18n();
  const n = (value: number | null): string => (value === null ? t('common.none') : number(value));
  const { totals } = overview;
  return (
    <div className="adm-kpis">
      <KpiCard label={t('companies.kpi.companies')} value={n(totals.companies)} />
      <KpiCard label={t('companies.kpi.active')} value={n(totals.activeCompanies7d)} />
      <KpiCard label={t('companies.kpi.alerts')} value={n(totals.alerts24h)} />
      <KpiCard label={t('companies.kpi.checks')} value={n(totals.checksPerMinute)} />
    </div>
  );
}

export function CompaniesPage() {
  const { t } = useI18n();
  const [region, setRegion] = useState<RegionFilter>('all');
  const query = useCompanies(region);
  const data = query.data;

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
      {query.isError && <QueryError error={query.error} onRetry={() => void query.refetch()} />}
      {query.isPending && <Loading />}
      {data !== undefined && (
        <>
          <Kpis overview={data} />
          {data.truncated && (
            <Banner icon={<WarningCircle size={18} />} title={t('companies.truncated')} />
          )}
          {data.companies.length === 0 ? (
            <EmptyState icon={<Buildings size={28} />} title={t('companies.empty.title')} description={t('companies.empty.text')} />
          ) : (
            <Table caption={t('companies.caption')}>
              <thead>
                <tr>
                  <Th>{t('companies.col.company')}</Th>
                  <Th numeric>{t('companies.col.members')}</Th>
                  <Th>{t('companies.col.region')}</Th>
                  <Th numeric>{t('companies.col.checks')}</Th>
                  <Th numeric>{t('companies.col.incidents')}</Th>
                  <Th>{t('companies.col.status')}</Th>
                </tr>
              </thead>
              <tbody>
                {data.companies.map((company) => (
                  <Row key={company.id} company={company} />
                ))}
              </tbody>
            </Table>
          )}
          <p className="adm-muted adm-small">{t('companies.privacy')}</p>
        </>
      )}
    </>
  );
}
