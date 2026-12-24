import { EmptyState } from '@dozor/ui/empty-state';
import { Tag } from '@dozor/ui/tag';
import { TreeStructure } from '@phosphor-icons/react/dist/ssr/TreeStructure';
import { Link } from '@tanstack/react-router';
import { useMemo } from 'react';
import { messages } from './messages';
import type { ServiceRow, ServicesSource } from './source';
import { useAllServices } from './useServices';

/** The dependencies of one service, with the names looked up in the services the member may see. A name that is not there is not guessed. */
export function DepsTab({ source, service }: { source: ServicesSource; service: ServiceRow }) {
  const t = messages.useT();
  const all = useAllServices(source);
  const names = useMemo(() => new Map((all.data ?? []).map((r) => [r.id, r.name])), [all.data]);
  if (service.deps.length === 0) {
    return <EmptyState className="svc-empty" icon={<TreeStructure size={30} />} titleLevel={3} title={t('depsEmptyTitle')} description={t('depsEmptyText')} />;
  }
  return (
    <div className="svc-deps">
      {all.isError && <p className="svc-quiet" role="status">{t('depsNamesFailed')}</p>}
      <ul className="svc-list" aria-label={t('depsListLabel')}>
        {service.deps.map((d) => {
          const name = names.get(d.depends_on_id);
          return (
            <li key={d.depends_on_id} className="svc-list-row">
              <span className="svc-list-main">
                {name === undefined ? (
                  <span className="svc-quiet">{all.isPending ? '…' : t('depsUnknown')}</span>
                ) : (
                  <Link to="/services/$serviceId" params={{ serviceId: d.depends_on_id }} className="svc-name">{name}</Link>
                )}
              </span>
              <span className="svc-list-tags">
                <Tag variant="neutral">{d.source === 'traffic' ? t('depsTraffic') : t('depsManual')}</Tag>
                {!d.confirmed && <Tag variant="outline">{t('depsUnconfirmed')}</Tag>}
              </span>
            </li>
          );
        })}
      </ul>
      {service.deps.some((d) => !d.confirmed) && <p className="svc-quiet">{t('depsNote')}</p>}
    </div>
  );
}
