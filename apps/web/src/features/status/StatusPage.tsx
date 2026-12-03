import { Button } from '@dozor/ui/button';
import { EmptyState } from '@dozor/ui/empty-state';
import { Select } from '@dozor/ui/select';
import { Broadcast } from '@phosphor-icons/react/dist/ssr/Broadcast';
import { Plus } from '@phosphor-icons/react/dist/ssr/Plus';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ErrorScreen, hasRole, isAbort, isApiError, queryKey, useApi, useSession } from '../../app/public';
import { CreateDialog, type ServicesLoad } from './Dialogs';
import { Editor } from './Editor';
import { Preview, type PreviewLoad } from './Preview';
import { draftFromPage, type Draft } from './draft';
import { messages } from './messages';
import { createHttpStatusPagesSource, type PageRow, type StatusPagesSource } from './source';
import './status.css';

/** BUSINESS_LOGIC 1: a status page is company-level (Q-51): engineer and above without an environment limit change it; anyone who may see it views it. */
export function canManagePage(role: string | undefined, unrestrictedScope: boolean | undefined): boolean {
  return hasRole(role, 'engineer') && unrestrictedScope === true;
}
/** The domain is the admin's (rbac `status_page.domain`). */
export function canManageDomain(role: string | undefined, unrestrictedScope: boolean | undefined): boolean {
  return hasRole(role, 'admin') && unrestrictedScope === true;
}

// a refusal (4xx) is final; only a flaky network or a 5xx is worth one more try
const retryOnce = (count: number, error: unknown): boolean => !isAbort(error) && !(isApiError(error) && error.status >= 400 && error.status < 500) && count < 1;

function PageBody({ source, page, onSaved, onStale, onVerified }: { source: StatusPagesSource; page: PageRow; onSaved: (row: PageRow) => void; onStale: () => void; onVerified: () => void }) {
  const { company } = useSession();
  const orgId = company?.id ?? '';
  const canEdit = canManagePage(company?.role, company?.unrestrictedScope);
  const canDomain = canManageDomain(company?.role, company?.unrestrictedScope);
  const [draft, setDraft] = useState<Draft>(() => draftFromPage(page));

  const services = useQuery({ queryKey: queryKey({ orgId, envId: null }, 'status-pages', 'services'), queryFn: ({ signal }) => source.services(signal), retry: retryOnce, staleTime: 60_000 });
  const preview = useQuery({ queryKey: queryKey({ orgId, envId: null }, 'status-pages', 'preview', page.id), queryFn: ({ signal }) => source.preview(page.id, signal), retry: retryOnce });
  const refetchServices = services.refetch;
  const servicesLoad = useMemo<ServicesLoad>(
    () => ({ status: services.isError ? 'error' : services.isPending ? 'loading' : 'ready', services: services.data ?? [], retry: () => { void refetchServices(); } }),
    [services.isError, services.isPending, services.data, refetchServices],
  );
  const refetchPreview = preview.refetch;
  const load: PreviewLoad = preview.isError ? { kind: 'error', retry: () => { void refetchPreview(); } } : preview.data === undefined ? { kind: 'loading' } : { kind: 'ready', feed: preview.data };

  const saved = useCallback((row: PageRow) => { setDraft(draftFromPage(row)); onSaved(row); }, [onSaved]);
  // the saved page changed under the editor while nothing was edited (a verification, another tab): follow it
  const base = useRef(page);
  useEffect(() => {
    const before = JSON.stringify(draftFromPage(base.current));
    base.current = page;
    setDraft((cur) => (JSON.stringify(cur) === before ? draftFromPage(page) : cur));
  }, [page]);

  return (
    <div className="status-layout">
      <Editor source={source} page={page} draft={draft} setDraft={setDraft} canEdit={canEdit} canDomain={canDomain} services={servicesLoad} onSaved={saved} onStale={onStale} onVerified={onVerified} />
      <Preview draft={draft} load={load} />
    </div>
  );
}

/** The screen P1. `source` is the explicit parameter of the API (tests and demo bring a fake). */
export function StatusView({ source }: { source: StatusPagesSource }) {
  const t = messages.useT();
  const client = useQueryClient();
  const { company } = useSession();
  const orgId = company?.id ?? '';
  const canEdit = canManagePage(company?.role, company?.unrestrictedScope);
  const key = queryKey({ orgId, envId: null }, 'status-pages', 'list');
  const [creating, setCreating] = useState(false);
  const [chosen, setChosen] = useState<string | null>(null);

  const list = useQuery({ queryKey: key, queryFn: ({ signal }) => source.list(signal), retry: retryOnce });
  const stale = useCallback(() => { void client.invalidateQueries({ queryKey: key }); }, [client, key]);
  const onSaved = useCallback((row: PageRow) => {
    client.setQueryData<readonly PageRow[]>(key, (cur) => (cur ?? []).map((p) => (p.id === row.id ? row : p)));
    void client.invalidateQueries({ queryKey: key });
  }, [client, key]);

  const pages = list.data ?? [];
  const page = pages.find((p) => p.id === chosen) ?? pages[0];

  let body;
  if (list.isError && isApiError(list.error, 'forbidden')) body = <ErrorScreen kind="forbidden" />;
  else if (list.isError) body = <ErrorScreen kind="server" headingLevel={2} onRetry={() => { void list.refetch(); }} />;
  else if (list.isPending) body = <p role="status" className="status-quiet dz-text-muted">{t('loading')}</p>;
  else if (page === undefined) {
    body = (
      <EmptyState
        icon={<Broadcast size={30} />}
        titleLevel={2}
        title={t('emptyTitle')}
        description={canEdit ? t('emptyText') : t('emptyTextView')}
        {...(canEdit ? { action: <Button variant="secondary" onClick={() => { setCreating(true); }}>{t('emptyCta')}</Button> } : {})}
      />
    );
  } else {
    body = <PageBody key={page.id} source={source} page={page} onSaved={onSaved} onStale={stale} onVerified={stale} />;
  }

  return (
    <div className="status-page">
      <div className="status-head">
        <h1 className="status-title">{t('title')}</h1>
        {pages.length > 1 && page !== undefined && (
          <Select aria-label={t('pickPage')} className="status-pick" value={page.id} onChange={(e) => { setChosen(e.target.value); }}>
            {pages.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </Select>
        )}
        {canEdit && pages.length > 0 && <Button variant="secondary" className="status-add" icon={<Plus size={16} aria-hidden="true" />} onClick={() => { setCreating(true); }}>{t('add')}</Button>}
      </div>
      {body}
      {creating && (
        <CreateDialog
          source={source}
          onStale={stale}
          onClose={() => { setCreating(false); }}
          onDone={(row) => {
            setCreating(false);
            setChosen(row.id);
            client.setQueryData<readonly PageRow[]>(key, (cur) => [...(cur ?? []), row]);
            stale();
          }}
        />
      )}
    </div>
  );
}

/** In `vite --mode demo` (development only) the screen runs on the fake source: there is no server yet. */
function useDemoSource(): StatusPagesSource | null {
  const demo = import.meta.env.DEV && import.meta.env.MODE === 'demo';
  const [source, setSource] = useState<StatusPagesSource | null>(null);
  useEffect(() => {
    if (!demo) return;
    void import('./fake').then((m) => { setSource(m.createFakeStatusPages(m.SAMPLE_PAGES)); });
  }, [demo]);
  return source;
}

export default function StatusPageScreen() {
  const api = useApi();
  const http = useMemo(() => createHttpStatusPagesSource(api), [api]);
  const demo = useDemoSource();
  const demoMode = import.meta.env.DEV && import.meta.env.MODE === 'demo';
  if (demoMode && demo === null) return null;
  return <StatusView source={demo ?? http} />;
}
