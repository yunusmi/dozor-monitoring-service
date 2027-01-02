import { Button } from '@dozor/ui/button';
import { StatusDot } from '@dozor/ui/status-dot';
import { Tabs } from '@dozor/ui/tabs';
import { MapPin } from '@phosphor-icons/react/dist/ssr/MapPin';
import { PencilSimple } from '@phosphor-icons/react/dist/ssr/PencilSimple';
import { Trash } from '@phosphor-icons/react/dist/ssr/Trash';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useState } from 'react';
import { ErrorScreen, hasRole, isApiError, useSession } from '../../app/public';
import { DeploysList, useServiceOpsSource } from '../deploys/DeploysPage';
import type { ServiceOpsSource } from '../deploys/source';
import { AddressDialog } from './AddressDialog';
import { DeleteServiceDialog } from './DeleteDialogs';
import { DepsTab } from './DepsTab';
import { EditDialog } from './EditDialog';
import { EndpointsTab } from './EndpointsTab';
import { HistoryTab } from './HistoryTab';
import { SslTab } from './SslTab';
import { isTerraform, TerraformNote } from './Terraform';
import { canChange, dotOf, envEntry } from './logic';
import { messages } from './messages';
import { leaveNotice, useNotice } from './notice';
import { DOT_LABEL, typeLabelKey } from './present';
import type { ServicesSource } from './source';
import { isForbidden, useAllServices, useRefreshServices, useService, useServiceLists } from './useServices';
import { useServicesSource } from './useSource';
import './services.css';

type TabId = 'endpoints' | 'deps' | 'ssl' | 'deploys' | 'history';
type Open = 'edit' | 'delete' | 'address' | null;

export interface ServiceViewProps {
  source: ServicesSource;
  deploys: ServiceOpsSource;
  serviceId: string;
  now?: Date;
  /** Where the screen goes after the service is deleted (default: the list of services, S2). */
  listPath?: string;
}

/**
 * S3 with its tabs in the order of the mockup: Эндпоинты, Зависимости, SSL (K4), Деплои (K5), История (K6). `serviceId`, `source` and
 * `deploys` (the source of K5, features/deploys) are explicit parameters of the API: tests bring them.
 */
export function ServiceView({ source, deploys, serviceId, now, listPath = '/services' }: ServiceViewProps) {
  const t = messages.useT();
  const { company, environment } = useSession();
  const navigate = useNavigate();
  const refresh = useRefreshServices();
  const lists = useServiceLists();
  const envId = environment?.id ?? null;
  const query = useService(source, serviceId, envId);
  const all = useAllServices(source, query.isSuccess);
  const [clock] = useState(() => now ?? new Date());
  const [tab, setTab] = useState<TabId>('endpoints');
  const [open, setOpen] = useState<Open>(null);
  const [notice, setNotice] = useNotice({ kind: 'service', id: serviceId });

  if (query.isError && isApiError(query.error, 'not_found')) return <ErrorScreen kind="notFound" backTo="/services" />;
  if (query.isError && isForbidden(query.error)) return <ErrorScreen kind="forbidden" />;
  if (query.isError) return <ErrorScreen kind="server" error={query.error} onRetry={() => { void query.refetch(); }} />;
  if (query.isPending) return <p className="svc-quiet" role="status" aria-busy="true">{t('serviceLoading')}</p>;

  const service = query.data;
  const entry = envEntry(service, envId);
  const dot = dotOf(service.summary);
  const mayChange = canChange(company, service);
  const type = t(typeLabelKey(service.type));
  const other = service.envs.length > 1;
  const envs = (company?.environments ?? []).map((e) => ({ id: e.id, name: e.name }));
  const addressEnv = envId !== null && envs.some((e) => e.id === envId) ? envId : (envs[0]?.id ?? null);

  const deleted = async (): Promise<void> => {
    // the cached lists lose it before the list is shown, so no link to it is there while they are read again; reading first would
    // turn this screen into "not found" under the person
    await lists.drop(service.id);
    // the screen of the service is over: the list says what happened (the router moves the focus to the main region)
    leaveNotice(company?.id ?? '', { kind: 'services' }, t('deleteServiceDone', { name: service.name }));
    await navigate({ to: listPath });
    await refresh();
  };

  return (
    <div className="svc-page">
      <nav aria-label={t('breadcrumbLabel')} className="svc-crumbs">
        <Link to="/services" className="svc-crumb">{t('breadcrumb')}</Link>
        <span aria-hidden="true"> / </span>
        <span aria-current="page">{service.name}</span>
      </nav>

      <header className="svc-head">
        <div className="svc-head-text">
          <h1 className="svc-heading svc-heading-row">
            <StatusDot status={dot} label={t(DOT_LABEL[dot])} />
            <span className="svc-title-name">{service.name}</span>
          </h1>
          <p className="svc-quiet">{service.owner_team === null ? t('serviceMetaNoTeam', { type }) : t('serviceMeta', { type, team: service.owner_team })}</p>
          {/* Q-124: shown to everybody who sees the service, a viewer too: it explains why a change may not last */}
          {isTerraform(service.managed_by) && <TerraformNote subject="service" />}
        </div>
        {mayChange && (
          <div className="svc-head-actions">
            <Button variant="secondary" icon={<PencilSimple size={16} aria-hidden="true" />} onClick={() => { setOpen('edit'); }}>{t('edit')}</Button>
            {/* not in the mockup (S3 has "Изменить" only); secondary like the delete of a company in X (no accent: nothing is wrong yet) */}
            <Button variant="secondary" icon={<Trash size={16} aria-hidden="true" />} onClick={() => { setOpen('delete'); }}>{t('deleteService')}</Button>
          </div>
        )}
      </header>

      <p role="status" className="svc-notice">{notice}</p>

      <p className="svc-baseurl">
        <span className="svc-quiet">{t('baseUrl')} </span>
        <span className="svc-mono">{entry?.base_url ?? t('baseUrlNone')}</span>
        {other && <span className="svc-quiet"> · {t('baseUrlOthers')}</span>}
        {mayChange && addressEnv !== null && (
          <Button variant="ghost" className="svc-address-edit" icon={<MapPin size={14} aria-hidden="true" />} onClick={() => { setOpen('address'); }}>
            {entry?.base_url == null ? t('addressSet') : t('addressEdit')}
          </Button>
        )}
      </p>

      {hasRole(company?.role, 'viewer') && (
        <nav aria-label={t('moreLabel')} className="svc-sections">
          {/* Routes of features/deploys (K3) and heartbeat (X5); paths are hardcoded: app/public does not export them. Both need viewer
              (their feature.ts), so the role check is the same as the route guard. Deploys (K5) are a tab below (README S3). */}
          <Link to="/services/$serviceId/metrics" params={{ serviceId: service.id }} className="svc-section-link">{t('linkMetrics')}</Link>
          <Link to="/services/$serviceId/heartbeat" params={{ serviceId: service.id }} className="svc-section-link">{t('linkHeartbeat')}</Link>
        </nav>
      )}

      <Tabs
        label={t('tabsLabel')}
        value={tab}
        onChange={(id) => { setTab(id as TabId); }}
        items={[
          { id: 'endpoints', label: t('tabEndpoints'), panel: <EndpointsTab source={source} serviceId={service.id} managedBy={service.managed_by} envId={envId} mayAdd={mayChange} onNotice={setNotice} /> },
          { id: 'deps', label: t('tabDeps'), panel: <DepsTab source={source} service={service} /> },
          { id: 'ssl', label: t('tabSsl'), panel: <SslTab source={source} serviceId={service.id} envId={envId} mayChange={mayChange} /> },
          { id: 'deploys', label: t('tabDeploys'), panel: <DeploysList source={deploys} serviceId={service.id} name={service.name} /> },
          { id: 'history', label: t('tabHistory'), panel: <HistoryTab source={source} serviceId={service.id} name={service.name} envId={envId} now={clock} /> },
        ]}
      />

      {mayChange && open === 'edit' && (
        <EditDialog
          source={source}
          target={service}
          existing={all.data ?? []}
          onClose={() => { setOpen(null); }}
          onDone={(saved) => { setOpen(null); setNotice(t('editedNotice', { name: saved.name })); }}
        />
      )}
      {mayChange && open === 'delete' && (
        <DeleteServiceDialog
          name={service.name}
          managedBy={service.managed_by}
          remove={() => source.remove(service.id)}
          onClose={() => { setOpen(null); }}
          onDone={() => { setOpen(null); void deleted(); }}
        />
      )}
      {mayChange && open === 'address' && addressEnv !== null && (
        <AddressDialog
          source={source}
          service={service}
          envs={envs}
          initialEnvId={addressEnv}
          onClose={() => { setOpen(null); }}
          onDone={(env) => { setOpen(null); setNotice(t('addressSaved', { env })); }}
        />
      )}
    </div>
  );
}

export default function ServicePage() {
  const source = useServicesSource();
  const deploys = useServiceOpsSource();
  const params: unknown = useParams({ strict: false });
  const serviceId = typeof params === 'object' && params !== null && 'serviceId' in params && typeof params.serviceId === 'string' ? params.serviceId : undefined;
  return source === null || deploys === null || serviceId === undefined ? null : <ServiceView source={source} deploys={deploys} serviceId={serviceId} />;
}
