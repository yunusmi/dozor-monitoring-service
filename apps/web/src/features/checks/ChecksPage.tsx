import { Button } from '@dozor/ui/button';
import { EmptyState } from '@dozor/ui/empty-state';
import { Segmented } from '@dozor/ui/segmented';
import { StatusDot, type DotStatus } from '@dozor/ui/status-dot';
import { Table, Td, Th } from '@dozor/ui/table';
import { Tag } from '@dozor/ui/tag';
import { PencilSimple } from '@phosphor-icons/react/dist/ssr/PencilSimple';
import { Plus } from '@phosphor-icons/react/dist/ssr/Plus';
import { Pulse } from '@phosphor-icons/react/dist/ssr/Pulse';
import { WarningCircle } from '@phosphor-icons/react/dist/ssr/WarningCircle';
import { Link } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { ErrorScreen, hasRole, isAbort, isApiError, queryKey, useApi, useFormat, useSession } from '../../app/public';
import { canChange } from '../services/logic';
import { useNotice } from '../services/notice';
import { isForbidden } from '../services/useServices';
import { createHttpAllChecksSource, loadAllChecks, loadSslReadings, MAX_SERVICES, MAX_SSL_READINGS, type AllChecksSource } from './allSource';
import { certTexts, rowCertText } from './CertInfo';
import { isKnownKind } from './contract';
import { KIND_LABEL } from './kinds';
import { applyFilter, countByFilter, shownFilters, sortRows, toRows, type EveryText, type FilterId, type FromText, type Row, type RowState } from './listModel';
import { messages } from './messages';
import type { MessageKey } from './model';
import { quorumWarning } from './quorum';
import './checks.css';

type T = ReturnType<typeof messages.useT>;

const FILTER_LABEL: Readonly<Record<FilterId, MessageKey>> = {
  all: 'filterAll',
  http: 'filterHttp',
  ssl: 'filterSsl',
  data: 'filterData',
  servers: 'filterServers',
  heartbeat: 'filterHeartbeat',
  k8s: 'filterK8s',
  network: 'filterNetwork',
  other: 'filterOther',
};
/** Healthy is grey and quiet; a failure carries the accent, a warning the dimmer accent, nothing known a dim ring. */
const DOT: Readonly<Record<RowState, { status: DotStatus; label: MessageKey }>> = {
  up: { status: 'healthy', label: 'dotUp' },
  down: { status: 'problem', label: 'dotDown' },
  warning: { status: 'degraded', label: 'dotWarning' },
  none: { status: 'unknown', label: 'dotNone' },
};

/** How long the SSL readings of G1 count as fresh (a certificate changes over days, an SSL check runs every few hours). */
export const SSL_READINGS_STALE_MS = 5 * 60_000;

const retryRead = (count: number, error: unknown): boolean => !isAbort(error) && !(isApiError(error) && error.status >= 400 && error.status < 500) && count < 1;

function everyText(t: T, e: EveryText): string {
  switch (e.kind) {
    case 'seconds': return t('everySeconds', { count: e.count });
    case 'minutes': return t('everyMinutes', { count: e.count });
    case 'hours': return t('everyHours', { count: e.count });
    case 'cron': return t('everyCron');
    default: return t('everyNone');
  }
}

function fromText(t: T, f: FromText): string {
  switch (f.kind) {
    case 'regions': return t('fromRegions', { count: f.count });
    case 'cloud': return t('fromCloud');
    case 'agents': return f.count === 1 ? t('fromAgent') : t('fromAgents', { count: f.count });
    case 'mixed': return t('fromMixed');
    case 'ping': return t('fromPing');
    default: return t('fromNone');
  }
}

/** G1 "All checks": every check of the services of one environment, filtered by kind. `source` is explicit for tests. */
export function AllChecksView({ source }: { source: AllChecksSource }) {
  const t = messages.useT();
  const { company, environment } = useSession();
  const orgId = company?.id ?? '';
  const envs = useMemo(() => company?.environments ?? [], [company]);
  const [envPick, setEnvPick] = useState<string | null>(environment?.id ?? null);
  const envId = envs.some((e) => e.id === envPick) ? envPick : (envs[0]?.id ?? null);
  const [filter, setFilter] = useState<FilterId>('all');
  const mayEdit = hasRole(company?.role, 'engineer');
  // a check deleted in K1 opened from here (T-389)
  const [notice] = useNotice({ kind: 'checks' });

  const query = useQuery({
    queryKey: queryKey({ orgId, envId }, 'checks', 'all'),
    queryFn: ({ signal }) => loadAllChecks(source, envId ?? '', signal),
    enabled: envId !== null,
    retry: retryRead,
  });
  // K4: the recent results of each SSL check (the decisive one and the certificate served on them), read after the list (the list
  // is shown at once)
  const sslChecks = useMemo(() => (query.data?.items ?? []).filter((i) => i.check.kind === 'ssl').map((i) => ({ id: i.check.id, runFrom: i.check.runFrom })), [query.data]);
  const sslIds = sslChecks.map((c) => `${c.id}@${c.runFrom.join('+')}`);
  const readings = useQuery({
    queryKey: queryKey({ orgId, envId }, 'checks', 'all', 'ssl-latest', sslIds.join(',')),
    queryFn: ({ signal }) => loadSslReadings(source, sslChecks, envId ?? '', signal),
    enabled: envId !== null && sslIds.length > 0,
    retry: retryRead,
    // up to MAX_SSL_READINGS requests per load: kept for a while and not repeated on focus, well under the caller limit of the API
    staleTime: SSL_READINGS_STALE_MS,
    refetchOnWindowFocus: false,
  });
  const rows = useMemo(() => sortRows(toRows(query.data?.items ?? [], readings.data?.byId)), [query.data, readings.data]);
  const readingSsl = readings.isPending && sslIds.length > 0;
  const counts = useMemo(() => countByFilter(rows), [rows]);
  const shown = useMemo(() => applyFilter(rows, filter), [rows, filter]);
  const envName = envs.find((e) => e.id === envId)?.name ?? '';

  let body;
  if (envId === null) body = <p className="chk-quiet" role="status">{t('allNoEnvs')}</p>;
  else if (query.isError && isForbidden(query.error)) body = <ErrorScreen kind="forbidden" headingLevel={2} />;
  else if (query.isError) body = <ErrorScreen kind="server" headingLevel={2} onRetry={() => { void query.refetch(); }} />;
  else if (query.isPending) body = <p className="chk-quiet" role="status" aria-busy="true">{t('allLoading')}</p>;
  else if (rows.length === 0) {
    body = <EmptyState icon={<Pulse size={30} />} titleLevel={2} title={t('allEmptyTitle')} description={t('allEmptyText')} action={<Link to="/services">{t('allEmptyCta')}</Link>} />;
  } else {
    body = (
      <>
        <div className="chk-chips" role="group" aria-label={t('allFiltersLabel')}>
          {shownFilters(counts, filter).map((f) => (
            <button key={f} type="button" className="chk-chip" aria-pressed={filter === f} onClick={() => { setFilter(f); }}>
              <Tag variant={filter === f ? 'accent' : 'neutral'}>{t(FILTER_LABEL[f], { count: counts[f] })}</Tag>
            </button>
          ))}
        </div>
        {query.data.truncated && <p className="chk-warn" role="note">{t('allTruncated', { count: MAX_SERVICES })}</p>}
        {readings.data !== undefined && readings.data.truncated && <p className="chk-quiet" role="note">{t('certReadsTruncated', { count: MAX_SSL_READINGS })}</p>}
        {(readings.isError || (readings.data !== undefined && readings.data.failed > 0)) && (
          <p className="chk-warn" role="note">{t('certReadsFailed', { count: readings.data?.failed ?? Math.min(sslIds.length, MAX_SSL_READINGS) })}</p>
        )}
        {shown.length === 0 ? (
          <p className="chk-quiet" role="status">
            {t('allFilterEmpty')} <Button variant="ghost" onClick={() => { setFilter('all'); }}>{t('allShowAll')}</Button>
          </p>
        ) : (
          <div className="chk-scroll">
            <Table caption={t('allCaption', { env: envName })} className="chk-all">
              <thead>
                <tr>
                  <Th>{t('colCheck')}</Th>
                  <Th>{t('colType')}</Th>
                  <Th>{t('colEvery')}</Th>
                  <Th>{t('colFrom')}</Th>
                  {mayEdit && <Th><span className="dz-sr-only">{t('colActions')}</span></Th>}
                </tr>
              </thead>
              <tbody>
                {shown.map((row) => <CheckLine key={row.id} row={row} mayEdit={mayEdit} readingSsl={readingSsl} />)}
              </tbody>
            </Table>
          </div>
        )}
      </>
    );
  }

  return (
    <div className="chk-page">
      <div className="chk-head chk-all-head">
        <h1 className="chk-title">{t('allHeading')}</h1>
        {envs.length > 1 && envId !== null && (
          <Segmented label={t('allEnvLabel')} value={envId} options={envs.map((e) => ({ value: e.id, label: e.name }))} onChange={(v) => { setEnvPick(v); }} />
        )}
        {/* T-390: the drawer "Новая проверка" of the G1 mockup is the screen /checks/new; it asks for the service first */}
        {mayEdit && (
          <Link to="/checks/new" search={{ from: 'all' }} className="dz-btn dz-btn-primary chk-all-new">
            <Plus size={16} aria-hidden="true" />{t('allNew')}
          </Link>
        )}
      </div>
      <p role="status" className="chk-notice">{notice}</p>
      {!mayEdit && rows.length > 0 && <p className="chk-quiet">{t('allReadOnly')}</p>}
      {body}
    </div>
  );
}

const ROW_CLASS: Readonly<Record<RowState, string | undefined>> = { down: 'chk-row-bad', warning: 'chk-row-warn', up: undefined, none: undefined };

function CheckLine({ row, mayEdit, readingSsl }: { row: Row; mayEdit: boolean; readingSsl: boolean }) {
  const t = messages.useT();
  const f = useFormat();
  const { company } = useSession();
  const dot = DOT[row.state];
  // Q-51 item 6: a limited member changes a check only when every environment of its service is theirs
  const editable = mayEdit && canChange(company, { envs: row.serviceEnvIds.map((id) => ({ env_id: id, base_url: null, enabled: true })) });
  const kind = isKnownKind(row.kind) ? t(KIND_LABEL[row.kind]) : t('kindOther');
  const ssl = row.sslDaysLeft === null ? null : row.sslDaysLeft < 0 ? t('sslExpired') : t('sslLeft', { count: row.sslDaysLeft });
  // K4 on the row: issuer and expiry date of a reading, or how the newest result stands; "reading" while it loads, never "valid"
  const texts = row.cert === null || (row.cert.source === 'none' && readingSsl) ? null : certTexts(t, f, row.cert);
  const cert = row.cert === null ? null : texts === null ? { meta: t('certReading'), tone: 'quiet' as const } : { meta: rowCertText(texts), tone: texts.tone };
  // T-423 (Q-20): a check whose quorum can never be met says so on its row
  const quorum = row.quorum === null ? null : quorumWarning(row.quorum);
  return (
    <tr className={ROW_CLASS[row.state]}>
      <Td>
        <span className="chk-all-name">
          <StatusDot status={dot.status} label={t(dot.label)} />
          <span className="chk-all-text">
            <Link to="/services/$serviceId" params={{ serviceId: row.serviceId }} className="chk-all-service">{row.serviceName}</Link>
            <span className="chk-all-target">{[row.target, ssl].filter((x) => x !== null && x !== '').join(' · ')}</span>
            {cert !== null && cert.meta !== '' && <span className={`chk-all-cert chk-cert-${cert.tone}`}>{cert.meta}</span>}
            {quorum !== null && (
              <span className="chk-all-quorum">
                <WarningCircle size={12} aria-hidden="true" />
                <span>{t(quorum.key, quorum.params)}</span>
              </span>
            )}
          </span>
        </span>
      </Td>
      <Td><Tag variant="neutral" className="chk-all-kind">{kind}</Tag></Td>
      <Td className="chk-all-meta">{everyText(t, row.every)}</Td>
      <Td className="chk-all-meta">{fromText(t, row.from)}</Td>
      {mayEdit && (
        <Td>
          {editable && isKnownKind(row.kind) && (
            <Link
              to="/services/$serviceId/checks/$checkId/edit"
              params={{ serviceId: row.serviceId, checkId: row.id }}
              search={{ from: 'all' }}
              className="chk-all-edit"
              aria-label={t('editCheck', { name: row.serviceName, target: row.target })}
            >
              <PencilSimple size={16} aria-hidden="true" />
            </Link>
          )}
        </Td>
      )}
    </tr>
  );
}

/** HTTP in the app, the fake in demo mode (`vite --mode demo`, development only). */
function useAllChecksSource(): AllChecksSource | null {
  const api = useApi();
  const http = useMemo(() => createHttpAllChecksSource(api), [api]);
  const demo = import.meta.env.DEV && import.meta.env.MODE === 'demo';
  const [fake, setFake] = useState<AllChecksSource | null>(null);
  useEffect(() => {
    if (!demo) return;
    void import('./fakeList').then((m) => { setFake(m.createFakeAllChecksSource(m.sampleSsl())); });
  }, [demo]);
  return demo ? fake : http;
}

export default function ChecksPage() {
  const source = useAllChecksSource();
  return source === null ? null : <AllChecksView source={source} />;
}
