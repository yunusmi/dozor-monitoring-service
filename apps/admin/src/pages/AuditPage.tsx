import { Button } from '@dozor/ui/button';
import { Table, Td, Th } from '@dozor/ui/table';
import { useAudit } from '../api/queries';
import { useI18n } from '../i18n/I18n';
import { Loading, QueryError } from './QueryError';

export function AuditPage() {
  const { t, dateTime } = useI18n();
  const query = useAudit();
  const rows = query.data?.pages.flatMap((page) => page.items);
  return (
    <>
      <div className="adm-head"><h1 className="adm-title">{t('nav.audit')}</h1></div>
      {query.isPending && <Loading />}
      {query.isError && <QueryError error={query.error} onRetry={() => void (query.isFetchNextPageError ? query.fetchNextPage() : query.refetch())} />}
      {rows?.length === 0 && <p className="adm-muted">{t('audit.empty')}</p>}
      {rows && rows.length > 0 && (
        <Table caption={t('nav.audit')}>
          <thead>
            <tr>
              <Th>{t('audit.time')}</Th>
              <Th>{t('audit.operator')}</Th>
              <Th>{t('audit.action')}</Th>
              <Th>{t('audit.object')}</Th>
              <Th>{t('audit.org')}</Th>
            </tr>
          </thead>
          <tbody>
            {rows.map((entry) => (
              <tr key={entry.id}>
                <Td>{dateTime(entry.at)}</Td>
                <Td>{entry.operator}</Td>
                <Td>{entry.action}</Td>
                <Td>{entry.objectType} {entry.objectId}</Td>
                <Td>{entry.name ?? entry.orgId ?? t('common.none')}</Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
      {query.hasNextPage && (
        <Button loading={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>{t('common.more')}</Button>
      )}
    </>
  );
}
