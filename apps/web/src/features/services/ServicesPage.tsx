import { Button } from '@dozor/ui/button';
import { EmptyState } from '@dozor/ui/empty-state';
import { Input } from '@dozor/ui/input';
import { StatusDot } from '@dozor/ui/status-dot';
import { Table, Td, Th } from '@dozor/ui/table';
import { MagnifyingGlass } from '@phosphor-icons/react/dist/ssr/MagnifyingGlass';
import { Plus } from '@phosphor-icons/react/dist/ssr/Plus';
import { Link, useNavigate } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import { ErrorScreen, ListEmpty, useSession } from '../../app/public';
import { canCreate, dotOf, envEntry, groupServices, matchesQuery, rowsOfEnv, type GroupId } from './logic';
import { messages } from './messages';
import { useNotice } from './notice';
import { DOT_LABEL, typeIcon } from './present';
import type { ServiceRow, ServicesSource } from './source';
import { useServicesSource } from './useSource';
import { isForbidden, useServiceList } from './useServices';
import './services.css';

const GROUP_TITLE: Readonly<Record<GroupId, 'groupApps' | 'groupData' | 'groupServers'>> = { apps: 'groupApps', data: 'groupData', servers: 'groupServers' };

/** S2. `source` is the explicit parameter of the API: tests and previews bring a fake, the app brings the HTTP one. */
export function ServicesView({ source }: { source: ServicesSource }) {
  const t = messages.useT();
  const { company, environment } = useSession();
  const envId = environment?.id ?? null;
  const list = useServiceList(source, envId, envId !== null);
  const [query, setQuery] = useState('');
  const navigate = useNavigate();
  const mayCreate = canCreate(company);
  // a service deleted on its own screen (S3) is announced here
  const [notice] = useNotice({ kind: 'services' });

  const rows = useMemo(() => rowsOfEnv(list.data ?? [], envId), [list.data, envId]);
  const names = useMemo(() => new Map(rows.map((r) => [r.id, r.name])), [rows]);
  const shown = useMemo(() => rows.filter((r) => matchesQuery(r, envId, query)), [rows, envId, query]);
  const groups = useMemo(() => groupServices(shown), [shown]);

  const checksTotal = rows.every((r) => r.summary !== null) ? rows.reduce((sum, r) => sum + (r.summary?.checks ?? 0), 0) : null;

  let body;
  if (envId === null) body = <p className="svc-quiet" role="status">{t('noEnv')}</p>;
  else if (list.isError && isForbidden(list.error)) body = <ErrorScreen kind="forbidden" headingLevel={2} />;
  else if (list.isError) body = <ErrorScreen kind="server" error={list.error} headingLevel={2} onRetry={() => { void list.refetch(); }} />;
  else if (list.isPending) body = <p className="svc-quiet" role="status" aria-busy="true">{t('loading')}</p>;
  else if (rows.length === 0) body = <ListEmpty kind="services" />;
  else if (shown.length === 0) {
    body = (
      <EmptyState
        className="svc-empty"
        icon={<MagnifyingGlass size={30} />}
        titleLevel={2}
        title={t('noMatch', { query: query.trim() })}
        action={<Button variant="secondary" onClick={() => { setQuery(''); }}>{t('clearSearch')}</Button>}
      />
    );
  } else {
    body = (
      <div className="svc-groups">
        {groups.map((g) => (
          <section key={g.id} className="svc-group" aria-labelledby={`svc-group-${g.id}`}>
            <h2 id={`svc-group-${g.id}`} className="svc-group-title">{t('groupCount', { name: t(GROUP_TITLE[g.id]), count: g.rows.length })}</h2>
            <div className="svc-scroll">
              <Table caption={t('tableCaption', { name: t(GROUP_TITLE[g.id]) })} className="svc-table">
                <thead>
                  <tr>
                    <Th>{t('colService')}</Th>
                    <Th>{t('colChecks')}</Th>
                    <Th>{t('colDeps')}</Th>
                    <Th>{t('colOwner')}</Th>
                  </tr>
                </thead>
                <tbody>
                  {g.rows.map((row) => (
                    <ServiceLine key={row.id} row={row} envId={envId} names={names} />
                  ))}
                </tbody>
              </Table>
            </div>
          </section>
        ))}
      </div>
    );
  }

  return (
    <div className="svc-page">
      <header className="svc-head">
        <div className="svc-head-text">
          <h1 className="svc-heading">{t('title')}</h1>
          <p className="svc-quiet">
            {list.isSuccess && rows.length > 0 ? `${t('summaryServices', { count: rows.length })} · ${checksTotal === null ? t('summaryNoData') : t('summaryChecks', { count: checksTotal })}` : t('lead')}
          </p>
        </div>
        {mayCreate && envId !== null && (
          <Button variant="primary" icon={<Plus size={16} aria-hidden="true" />} onClick={() => { void navigate({ to: '/services/new' }); }}>{t('addService')}</Button>
        )}
      </header>

      <p role="status" className="svc-notice svc-notice-float">{notice}</p>

      {!mayCreate && list.isSuccess && rows.length > 0 && <p className="svc-quiet">{t('readOnlyNote')}</p>}

      {list.isSuccess && rows.length > 0 && (
        <div className="svc-search">
          <label htmlFor="svc-search-input" className="dz-sr-only">{t('searchLabel')}</label>
          <MagnifyingGlass size={16} aria-hidden="true" className="svc-search-icon" />
          <Input id="svc-search-input" type="search" className="svc-search-input" value={query} placeholder={t('searchPlaceholder')} autoComplete="off" onChange={(e) => { setQuery(e.target.value); }} />
        </div>
      )}

      {body}
    </div>
  );
}

function ServiceLine({ row, envId, names }: { row: ServiceRow; envId: string | null; names: ReadonlyMap<string, string> }) {
  const t = messages.useT();
  const entry = envEntry(row, envId);
  const dot = dotOf(row.summary);
  const known = row.deps.flatMap((d) => { const n = names.get(d.depends_on_id); return n === undefined ? [] : [n]; });
  const hidden = row.deps.length - known.length;
  const depsText = [...known, ...(hidden > 0 ? [`+${hidden}`] : [])].join(', ');
  return (
    <tr>
      <Td>
        <span className="svc-name-cell">
          <StatusDot status={dot} label={t(DOT_LABEL[dot])} />
          <span className="svc-type-icon">{typeIcon(row.type, 16)}</span>
          <span className="svc-name-text">
            <Link to="/services/$serviceId" params={{ serviceId: row.id }} className="svc-name">{row.name}</Link>
            <span className="svc-mono svc-base">
              {entry?.base_url ?? t('noAddress')}
              {entry?.enabled === false && <span className="svc-off"> · {t('switchedOff')}</span>}
            </span>
          </span>
        </span>
      </Td>
      <Td className="svc-meta">{row.summary === null ? <span className="svc-quiet">{t('noSummary')}</span> : t('checksCount', { count: row.summary.checks })}</Td>
      <Td className="svc-meta">{depsText === '' ? <span className="svc-quiet">{t('depsNone')}</span> : depsText}</Td>
      <Td className="svc-meta">{row.owner_team ?? <span className="svc-quiet">{t('ownerNone')}</span>}</Td>
    </tr>
  );
}

export default function ServicesPage() {
  const source = useServicesSource();
  return source === null ? null : <ServicesView source={source} />;
}
