import { Button } from '@dozor/ui/button';
import { EmptyState } from '@dozor/ui/empty-state';
import { Field } from '@dozor/ui/field';
import { Segmented } from '@dozor/ui/segmented';
import { Select } from '@dozor/ui/select';
import { StatusDot } from '@dozor/ui/status-dot';
import { Table, Td, Th } from '@dozor/ui/table';
import { Tag } from '@dozor/ui/tag';
import { Plus } from '@phosphor-icons/react/dist/ssr/Plus';
import { Siren } from '@phosphor-icons/react/dist/ssr/Siren';
import { Link, useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { ErrorScreen, ListEmpty, OfflineBanner, isApiError, useFormat, useSession } from '../../app/public';
import { useNow } from './clock';
import { CreateDialog } from './Dialogs';
import { useIncidentWords } from './labels';
import { messages } from './messages';
import { usePeople } from './people';
import { incidentLabel } from './present';
import { canWriteIncidents, isOpen } from './rules';
import { OPEN_LIMIT, type IncidentsSource, type ListView } from './source';
import { latestResolved, useIncidentList, useLastResolved, useRefreshIncidents } from './useIncidents';
import { useIncidentsSource } from './useSource';
import './incidents.css';

type SeverityFilter = 'any' | 'critical' | 'warning';
type Period = '7' | '30' | '90';
const DAY_MS = 86_400_000;

/** The start of the day (UTC) `days` ago: stable for a whole day, so it can be part of a query key. */
function periodStart(days: number, now: number): string {
  return new Date(Math.floor((now - days * DAY_MS) / DAY_MS) * DAY_MS).toISOString();
}

/** I1. `source` is the explicit parameter of the screen: tests and the demo bring a fake, the app brings the HTTP one. */
export function IncidentsView({ source }: { source: IncidentsSource }) {
  const t = messages.useT();
  const navigate = useNavigate();
  const { company, environment, snapshot } = useSession();
  const userId = snapshot.user.id;
  const words = useIncidentWords(userId);
  const people = usePeople(source, userId);
  const refresh = useRefreshIncidents();
  const [view, setView] = useState<ListView>('open');
  const [severity, setSeverity] = useState<SeverityFilter>('any');
  const [mineOnly, setMineOnly] = useState(false);
  const [period, setPeriod] = useState<Period>('30');
  const [creating, setCreating] = useState(false);
  const now = useNow(30_000);
  const from = periodStart(Number(period), now);
  const { result, items, partial } = useIncidentList(source, { view, mineOnly, from });
  // `envs` are the member's OWN environments (the session list), so a limited member can only create an incident in one of them
  const canWrite = canWriteIncidents(company?.role);
  const envs = (company?.environments ?? []).map((e) => ({ id: e.id, name: e.name }));

  const rows = severity === 'any' ? items : items.filter((i) => i.severity === severity);
  const openCount = view === 'open' ? items.length : null;
  const filtered = severity !== 'any' || mineOnly;
  // X7: nothing open and nothing filtered away. Only then is the last resolved incident asked for (the line under "Всё работает.").
  const quiet = view === 'open' && !filtered && result.isSuccess && items.length === 0 && !result.hasNextPage;
  const last = useLastResolved(source, from, quiet);
  const f = useFormat();

  let body;
  if (result.isError && isApiError(result.error) && (result.error.status === 403 || result.error.code === 'forbidden')) body = <ErrorScreen kind="forbidden" />;
  else if (result.isError) body = <ErrorScreen kind="server" error={result.error} headingLevel={2} onRetry={() => { void result.refetch(); }} />;
  else if (result.isPending) body = <p role="status" aria-busy="true" className="inc-quiet inc-pad">{t('loading')}</p>;
  else if (rows.length === 0 && result.hasNextPage) {
    // the filter hides everything loaded so far, but the next page may hold matches
    body = (
      <div className="inc-more">
        <p className="inc-quiet">{t('emptyFilteredText')}</p>
        <Button variant="secondary" loading={result.isFetchingNextPage} onClick={() => { void result.fetchNextPage(); }}>{t('loadMore')}</Button>
      </div>
    );
  } else if (quiet) {
    const lastOne = latestResolved(last.data ?? [], now);
    const lasted = lastOne === null ? null : words.lasted(lastOne, now);
    const note = lastOne === null || lastOne.resolved_at === null || lasted === null
      ? undefined
      : t('lastResolved', { ago: f.relative(Math.min(Date.parse(lastOne.resolved_at), now), new Date(now)), lasted });
    body = <ListEmpty kind="incidents" onAction={() => { setView('resolved'); }} {...(note === undefined ? {} : { note })} />;
  } else if (rows.length === 0) {
    body = (
      <EmptyState
        icon={<Siren size={30} />}
        titleLevel={2}
        title={t(view === 'open' ? 'emptyOpenTitle' : view === 'resolved' ? 'emptyResolvedTitle' : 'emptyAllTitle')}
        description={t('emptyFilteredText')}
      />
    );
  } else {
    body = (
      <>
        <Table caption={t('tableCaption')} className="inc-table">
          <thead>
            <tr>
              <Th>{t('colId')}</Th>
              <Th>{t('colIncident')}</Th>
              <Th>{t('colStatus')}</Th>
              <Th className="inc-col-owner">{t('colOwner')}</Th>
              <Th className="inc-col-start">{t('colStarted')}</Th>
              <Th className="inc-col-dur">{t('colDuration')}</Th>
            </tr>
          </thead>
          <tbody>
            {rows.map((i) => {
              const status = words.status(i);
              const open = isOpen(i.status);
              const lasted = words.lasted(i, now);
              return (
                <tr key={i.id} className={open ? 'inc-row inc-row-open' : 'inc-row'}>
                  <Td className="inc-cell-id">{incidentLabel(i.number)}</Td>
                  <Td>
                    <span className="inc-name">
                      <StatusDot status={!open ? 'healthy' : i.severity === 'critical' ? 'problem' : 'degraded'} label={open ? t('dotOpen') : t('dotResolved')} />
                      <span className="inc-name-text">
                        <Link to="/incidents/$incidentId" params={{ incidentId: i.id }} className="inc-link">{i.title}</Link>
                        <span className="inc-quiet">{[words.severity(i.severity), i.escalated && open ? t('escalatedMeta') : null].filter((p): p is string => p !== null).join(' · ')}</span>
                      </span>
                    </span>
                  </Td>
                  <Td><Tag variant={status.kind}>{status.text}</Tag></Td>
                  <Td className="inc-col-owner">{people.owner(i.acked_by)}</Td>
                  <Td className="inc-col-start">{words.started(i.started_at)}</Td>
                  <Td className="inc-col-dur">{lasted ?? ''}</Td>
                </tr>
              );
            })}
          </tbody>
        </Table>
        {partial && <p className="inc-quiet">{t('partialNote', { count: OPEN_LIMIT })}</p>}
        {result.hasNextPage && (
          <div className="inc-more">
            <Button variant="secondary" loading={result.isFetchingNextPage} onClick={() => { void result.fetchNextPage(); }}>{t('loadMore')}</Button>
          </div>
        )}
      </>
    );
  }

  const viewOptions = [
    { value: 'open' as const, label: openCount === null ? t('viewOpen') : t('viewOpenCount', { count: openCount }) },
    { value: 'resolved' as const, label: t('viewResolved') },
    { value: 'all' as const, label: t('viewAll') },
  ];

  return (
    <div className="inc-page">
      <OfflineBanner dataAt={result.dataUpdatedAt === 0 ? undefined : new Date(result.dataUpdatedAt)} onRetry={() => { void result.refetch(); }} />
      <div className="inc-list-head">
        <h1 className="inc-heading">{t('title')}</h1>
        <Segmented label={t('viewLabel')} options={viewOptions} value={view} onChange={setView} className="inc-view" />
        {/* I2 belongs to this section of the mockups; it has no entry of its own in the menu */}
        <Link to="/analytics" className="inc-link inc-analytics">{t('analyticsLink')}</Link>
        {canWrite && envs.length > 0 && (
          <Button variant="secondary" className="inc-create" icon={<Plus size={16} aria-hidden="true" />} onClick={() => { setCreating(true); }}>{t('createManual')}</Button>
        )}
      </div>
      <div className="inc-filters">
        <Field label={t('filterSeverity')} className="inc-filter">
          {(c) => (
            <Select {...c} value={severity} onChange={(e) => { setSeverity(e.target.value === 'critical' ? 'critical' : e.target.value === 'warning' ? 'warning' : 'any'); }}>
              <option value="any">{t('sevAny')}</option>
              <option value="critical">{t('sevCritical')}</option>
              <option value="warning">{t('sevWarning')}</option>
            </Select>
          )}
        </Field>
        <Field label={t('filterAssignee')} className="inc-filter">
          {(c) => (
            <Select {...c} value={mineOnly ? 'me' : 'any'} onChange={(e) => { setMineOnly(e.target.value === 'me'); }}>
              <option value="any">{t('assigneeAny')}</option>
              <option value="me">{t('assigneeMe')}</option>
            </Select>
          )}
        </Field>
        {view !== 'open' && (
          <Field label={t('filterPeriod')} className="inc-filter">
            {(c) => (
              <Select {...c} value={period} onChange={(e) => { setPeriod(e.target.value === '7' ? '7' : e.target.value === '90' ? '90' : '30'); }}>
                <option value="7">{t('period7')}</option>
                <option value="30">{t('period30')}</option>
                <option value="90">{t('period90')}</option>
              </Select>
            )}
          </Field>
        )}
      </div>
      {!canWrite && !result.isPending && !result.isError && <p className="inc-quiet">{t('readOnlyNote')}</p>}
      {body}
      {creating && (
        <CreateDialog
          source={source}
          envs={envs}
          initialEnvId={environment?.id ?? envs[0]?.id ?? ''}
          onClose={() => { setCreating(false); }}
          onStale={() => { void refresh(); }}
          onDone={(incident) => { setCreating(false); void refresh(); void navigate({ to: '/incidents/$incidentId', params: { incidentId: incident.id } }); }}
        />
      )}
    </div>
  );
}

export default function IncidentsPage() {
  const source = useIncidentsSource();
  if (source === null) return null;
  return <IncidentsView source={source} />;
}
