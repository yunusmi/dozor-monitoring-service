import { Link, useParams } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { ErrorScreen, isApiError, queryKey, useSession } from '../../app/public';
import { QueryState, retryOnce } from '../slo/shared';
import { messages } from './messages';
import type { ServiceOpsSource } from './source';
import './deploys.css';

export function useServiceId(): string | undefined {
  const params: unknown = useParams({ strict: false });
  return typeof params === 'object' && params !== null && 'serviceId' in params && typeof params.serviceId === 'string' ? params.serviceId : undefined;
}

/** Breadcrumbs, the name of the service and the links of its sections (the mockup tabs). The body is a render prop that gets the service name. */
export function ServiceFrame({ source, serviceId, current, children }: { source: ServiceOpsSource; serviceId: string; current: 'metrics' | 'deploys'; children: (name: string) => ReactNode }) {
  const t = messages.useT();
  const { company } = useSession();
  const service = useQuery({ queryKey: queryKey({ orgId: company?.id ?? '', envId: null }, 'service-ops', 'service', serviceId), queryFn: ({ signal }) => source.service(serviceId, signal), retry: retryOnce });
  if (service.isError && isApiError(service.error, 'not_found')) return <ErrorScreen kind="notFound" backTo="/services" />;
  const state = QueryState({ query: service, texts: { loading: t('serviceLoading'), errorTitle: t('errorTitle'), errorText: t('errorText'), retry: t('retry') } });
  if (state !== null) return <div className="dv-page">{state}</div>;
  const name = service.data?.name ?? '';
  const id = encodeURIComponent(serviceId);
  return (
    <div className="dv-page">
      <nav aria-label={t('breadcrumbLabel')} className="dp-crumbs">
        <Link to="/services" className="dp-link">{t('services')}</Link>
        <span aria-hidden="true"> / </span>
        <Link to={`/services/${id}`} className="dp-link">{name}</Link>
        <span aria-hidden="true"> / </span>
        <span aria-current="page">{current === 'metrics' ? t('metricsTitle') : t('deploysTitle')}</span>
      </nav>
      <h1 className="dv-title">{name}</h1>
      <nav aria-label={t('tabsLabel')} className="dp-tabs">
        <Link to={`/services/${id}`} className="dp-tab">{t('tabService')}</Link>
        <Link to={`/services/${id}/metrics`} className="dp-tab" {...(current === 'metrics' ? { 'aria-current': 'page' as const } : {})}>{t('tabMetrics')}</Link>
        <Link to={`/services/${id}/deploys`} className="dp-tab" {...(current === 'deploys' ? { 'aria-current': 'page' as const } : {})}>{t('tabDeploys')}</Link>
      </nav>
      {children(name)}
    </div>
  );
}
