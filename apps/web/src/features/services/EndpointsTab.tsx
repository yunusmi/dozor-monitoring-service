import { EmptyState } from '@dozor/ui/empty-state';
import { Menu, type MenuEntry } from '@dozor/ui/menu';
import { Table, Td, Th } from '@dozor/ui/table';
import { Tag } from '@dozor/ui/tag';
import { UptimeBars } from '@dozor/ui/uptime-bars';
import { DotsThreeVertical } from '@phosphor-icons/react/dist/ssr/DotsThreeVertical';
import { PencilSimple } from '@phosphor-icons/react/dist/ssr/PencilSimple';
import { Pulse } from '@phosphor-icons/react/dist/ssr/Pulse';
import { Trash } from '@phosphor-icons/react/dist/ssr/Trash';
import { useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { queryKey } from '../../app/public';
import { isEditableCheckKind } from './contract';
import { DeleteCheckDialog } from './DeleteDialogs';
import { belongsTo, isNotRunning } from './logic';
import { messages } from './messages';
import { kindLabelKey } from './present';
import { TabState } from './states';
import type { CheckRow, ServicesSource } from './source';
import { useCheckList, useRefreshServices, useServicesScope } from './useServices';

type T = ReturnType<typeof messages.useT>;

export function everyText(t: T, seconds: number | null): string {
  if (seconds === null) return t('latencyNone');
  if (seconds % 3600 === 0) return t('everyHours', { count: seconds / 3600 });
  if (seconds % 60 === 0) return t('everyMinutes', { count: seconds / 60 });
  return t('everySeconds', { count: seconds });
}

function expectText(t: T, row: CheckRow): string {
  const http = row.http;
  if (http === null) return '';
  const parts: string[] = [];
  if (http.status !== null) parts.push(t('expectStatus', { status: http.status }));
  if (http.jsonPath !== null) parts.push(http.equals === null ? http.jsonPath : t('expectJson', { path: http.jsonPath, value: http.equals }));
  if (http.maxMs !== null) parts.push(t('expectMax', { ms: http.maxMs }));
  return parts.length === 0 ? t('expectNone') : parts.join(' · ');
}

/** Endpoints are the checks that are not SSL (K4 has the certificates). A check limited to other environments is not shown here. */
export const endpointsOf = (checks: readonly CheckRow[], envId: string | null): CheckRow[] =>
  checks.filter((c) => c.kind !== 'ssl' && belongsTo(c, envId));

/** What the person knows a check by: method and path, or its kind (data, never translated). */
export const checkName = (t: T, row: CheckRow): string => (row.http === null ? t(kindLabelKey(row.kind)) : `${row.http.method} ${row.http.path}`);

export interface EndpointsTabProps {
  source: ServicesSource;
  serviceId: string;
  /** `managed_by` of the service: the delete of a check of a Terraform service says it may come back (T-402). */
  managedBy: string | null;
  envId: string | null;
  /** The member may change the service (canChange): add, edit and delete checks. */
  mayAdd: boolean;
  /** The sentence for the status line of the screen (a check was deleted). */
  onNotice: (text: string) => void;
}

export function EndpointsTab({ source, serviceId, managedBy, envId, mayAdd, onNotice }: EndpointsTabProps) {
  const t = messages.useT();
  const client = useQueryClient();
  const scope = useServicesScope(envId);
  const refresh = useRefreshServices();
  const query = useCheckList(source, serviceId, envId, true);
  const rows = useMemo(() => endpointsOf(query.data ?? [], envId), [query.data, envId]);
  const [deleting, setDeleting] = useState<CheckRow | null>(null);
  const addRef = useRef<HTMLAnchorElement>(null);
  // After a delete the row and the menu that opened the dialog are gone: the focus goes to "add endpoint", which stays on the tab (also
  // when the list is empty now). The effect runs after the dialog's own cleanup, which would put it back on the removed trigger.
  const focusAdd = useRef(false);
  useEffect(() => {
    if (!focusAdd.current) return;
    focusAdd.current = false;
    addRef.current?.focus();
  });

  const state = <TabState query={query} loading="endpointsLoading" errorTitle="tabErrorTitle" />;
  const dialog =
    deleting === null ? null : (
      <DeleteCheckDialog
        name={checkName(t, deleting)}
        managedBy={managedBy}
        remove={() => source.removeCheck(deleting.id)}
        onClose={() => { setDeleting(null); }}
        onDone={(notice) => {
          const gone = deleting.id;
          // the row leaves at once, the lists are read again behind it
          client.setQueryData<readonly CheckRow[]>(queryKey(scope, 'checks', 'list', serviceId), (old) => old?.filter((c) => c.id !== gone));
          focusAdd.current = true;
          setDeleting(null);
          onNotice(notice);
          void refresh();
        }}
      />
    );
  if (!query.isSuccess) return <>{state}{dialog}</>;
  // route of features/checks (T-040), minRole engineer; the path is hardcoded: app/public does not export it
  const add = mayAdd ? <Link ref={addRef} to="/services/$serviceId/checks/new" params={{ serviceId }} className="svc-section-link">{t('addEndpoint')}</Link> : null;
  if (rows.length === 0) {
    return <>{add}<EmptyState className="svc-empty" icon={<Pulse size={30} />} titleLevel={3} title={t('endpointsEmptyTitle')} description={t('endpointsEmptyText')} />{dialog}</>;
  }
  return (
    <div className="svc-scroll">
      {add}
      {dialog}
      <Table caption={t('endpointsTitle')} className="svc-table svc-endpoints">
        <thead>
          <tr>
            <Th>{t('colEndpoint')}</Th>
            <Th>{t('colRecent')}</Th>
            <Th numeric>{t('colLatency')}</Th>
            <Th numeric>{t('colEvery')}</Th>
            {mayAdd && <Th><span className="dz-sr-only">{t('colActions')}</span></Th>}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const recent = row.stats?.recent ?? [];
            const failing = recent[recent.length - 1] === 'down';
            const down = recent.filter((r) => r === 'down').length;
            return (
              <tr key={row.id} className={failing ? 'svc-row-bad' : undefined}>
                <Td>
                  {row.http === null ? (
                    <span className="svc-endpoint"><Tag variant="neutral">{t(kindLabelKey(row.kind))}</Tag></span>
                  ) : (
                    <span className="svc-endpoint">
                      <span className="svc-mono"><span className="svc-method">{row.http.method}</span> {row.http.path}</span>
                      <span className="svc-meta">{expectText(t, row)}</span>
                    </span>
                  )}
                </Td>
                <Td>
                  {isNotRunning(row) ? (
                    <Tag variant="outline" title={t('notRunningHint')}>{t('notRunning')}</Tag>
                  ) : row.stats === null || recent.length === 0 ? (
                    <span className="svc-quiet">{t('recentNone')}</span>
                  ) : (
                    <UptimeBars days={recent.map((r) => ({ state: r }))} label={t('recentLabel', { count: recent.length, down })} />
                  )}
                </Td>
                <Td numeric className={failing ? 'svc-bad' : 'svc-meta'}>{row.stats?.p95Ms == null ? t('latencyNone') : t('latencyMs', { ms: Math.round(row.stats.p95Ms) })}</Td>
                <Td numeric className="svc-meta">{everyText(t, row.intervalS)}</Td>
                {mayAdd && (
                  <Td className="svc-row-actions">
                    <RowMenu serviceId={serviceId} row={row} onDelete={() => { setDeleting(row); }} />
                  </Td>
                )}
              </tr>
            );
          })}
        </tbody>
      </Table>
    </div>
  );
}

/**
 * The ⋮ of a row in the mockup S3: edit (K1, a route of features/checks, minRole engineer; the path is hardcoded: app/public does not
 * export it; a kind of a newer server has no form here, so no edit) and delete.
 */
function RowMenu({ serviceId, row, onDelete }: { serviceId: string; row: CheckRow; onDelete: () => void }) {
  const t = messages.useT();
  const navigate = useNavigate();
  const items: MenuEntry[] = [];
  if (isEditableCheckKind(row.kind)) {
    items.push({
      id: 'edit',
      label: t('rowEdit'),
      icon: <PencilSimple size={16} aria-hidden="true" />,
      href: `/services/${encodeURIComponent(serviceId)}/checks/${encodeURIComponent(row.id)}/edit`,
      onSelect: (e) => {
        e.preventDefault();
        void navigate({ to: '/services/$serviceId/checks/$checkId/edit', params: { serviceId, checkId: row.id } });
      },
    });
  }
  items.push({ id: 'delete', label: t('rowDelete'), icon: <Trash size={16} aria-hidden="true" />, danger: true, onSelect: onDelete });
  return <Menu align="end" label={t('rowActions', { name: checkName(t, row) })} trigger={<DotsThreeVertical size={18} aria-hidden="true" />} triggerClassName="dz-btn-icon svc-row-menu" items={items} />;
}
