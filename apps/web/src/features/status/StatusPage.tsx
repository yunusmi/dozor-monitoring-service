import { Button } from '@dozor/ui/button';
import { EmptyState } from '@dozor/ui/empty-state';
import { Dialog } from '@dozor/ui/dialog';
import { Select } from '@dozor/ui/select';
import { Tag } from '@dozor/ui/tag';
import { Broadcast } from '@phosphor-icons/react/dist/ssr/Broadcast';
import { Plus } from '@phosphor-icons/react/dist/ssr/Plus';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ErrorScreen, hasRole, isAbort, isApiError, queryKey, useApi, useLeaveGuard, useSession } from '../../app/public';
import { CreateDialog, type ServicesLoad } from './Dialogs';
import { Editor } from './Editor';
import { componentsSignature, Preview, type PreviewLoad, type ReadFeed } from './Preview';
import { changedElsewhere, conflictFields, draftFromPage, isDirty, rebaseDraft, type ConflictField, type Draft } from './draft';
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

function PageBody({ source, page, onSaved, onStale, onVerified, onDirtyChange }: { source: StatusPagesSource; page: PageRow; onSaved: (row: PageRow) => void; onStale: () => void; onVerified: () => void; onDirtyChange: (dirty: boolean) => void }) {
  const { company } = useSession();
  const client = useQueryClient();
  const orgId = company?.id ?? '';
  const canEdit = canManagePage(company?.role, company?.unrestrictedScope);
  const canDomain = canManageDomain(company?.role, company?.unrestrictedScope);
  // `base` is the saved page the draft was made from: the patch is computed against it, never against a newer page the draft has not seen
  const [base, setBase] = useState<PageRow>(page);
  const [draft, setDraft] = useState<Draft>(() => draftFromPage(page));
  const [elsewhere, setElsewhere] = useState<readonly ConflictField[] | null>(null);
  const latest = useRef({ base, draft });
  latest.current = { base, draft };

  // the preview is asked for one saved page: the signature of its components is part of the key, so a publish or a change elsewhere that
  // moves services reads a new answer, and the answer carries the signature it was read for (liveStateOf drops any other)
  const previewKey = queryKey({ orgId, envId: null }, 'status-pages', 'preview', page.id);
  const baseSignature = componentsSignature(base);
  const services = useQuery({ queryKey: queryKey({ orgId, envId: null }, 'status-pages', 'services'), queryFn: ({ signal }) => source.services(signal), retry: retryOnce, staleTime: 60_000 });
  const preview = useQuery({
    queryKey: [...previewKey, baseSignature],
    queryFn: async ({ signal }): Promise<ReadFeed> => ({ feed: await source.preview(page.id, signal), base: baseSignature }),
    retry: retryOnce,
  });
  const refetchServices = services.refetch;
  const servicesLoad = useMemo<ServicesLoad>(
    () => ({ status: services.isError ? 'error' : services.isPending ? 'loading' : 'ready', services: services.data ?? [], retry: () => { void refetchServices(); } }),
    [services.isError, services.isPending, services.data, refetchServices],
  );
  const refetchPreview = preview.refetch;
  const load: PreviewLoad = preview.isError ? { kind: 'error', retry: () => { void refetchPreview(); } } : preview.data === undefined ? { kind: 'loading' } : { kind: 'ready', read: preview.data };

  const saved = useCallback((row: PageRow) => {
    setBase(row);
    setDraft(draftFromPage(row));
    setElsewhere(null);
    void client.invalidateQueries({ queryKey: previewKey });
    onSaved(row);
  // previewKey is rebuilt every render from the same values
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, onSaved, orgId, page.id]);

  // The saved page changed under the editor (a verification, a refetch after an unknown outcome, another person): untouched fields follow it,
  // touched ones keep the edit; a draft with edits tells the person.
  useEffect(() => {
    const { base: before, draft: mine } = latest.current;
    if (JSON.stringify(before) === JSON.stringify(page)) return;
    // the updater form: a keystroke typed since the last render is not lost; the banner is decided on the latest rendered draft
    setDraft((cur) => rebaseDraft(cur, before, page));
    setBase(page);
    // the live state may have moved with the page (services, the response time option): read it again
    void client.invalidateQueries({ queryKey: queryKey({ orgId, envId: null }, 'status-pages', 'preview', page.id) });
    // a banner only when something is still unpublished after the merge (a save that was applied although its answer was lost leaves none)
    if (changedElsewhere(before, page) && isDirty(rebaseDraft(mine, before, page), page)) setElsewhere(conflictFields(mine, before, page));
  }, [page, client, orgId]);

  return (
    <div className="status-layout">
      <Editor
        source={source}
        page={base}
        draft={draft}
        setDraft={setDraft}
        canEdit={canEdit}
        canDomain={canDomain}
        services={servicesLoad}
        elsewhere={elsewhere === null ? null : { conflicts: elsewhere, reload: () => { setDraft(draftFromPage(page)); setBase(page); setElsewhere(null); }, keep: () => { setElsewhere(null); } }}
        onDiscard={() => { setDraft(draftFromPage(base)); setElsewhere(null); }}
        onDirtyChange={onDirtyChange}
        onSaved={saved}
        onStale={onStale}
        onVerified={onVerified}
      />
      <Preview draft={draft} saved={base} load={load} />
    </div>
  );
}

function LeaveDialog({ onStay, onLeave }: { onStay: () => void; onLeave: () => void }) {
  const t = messages.useT();
  const stay = useRef<HTMLButtonElement>(null);
  return (
    <Dialog
      open
      role="alertdialog"
      onClose={onStay}
      title={t('leaveTitle')}
      initialFocus={stay}
      actions={
        <>
          <Button ref={stay} variant="secondary" onClick={onStay}>{t('leaveStay')}</Button>
          <Button variant="ghost" onClick={onLeave}>{t('leaveGo')}</Button>
        </>
      }
    >
      <p className="status-quiet">{t('leaveText')}</p>
    </Dialog>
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
  const [dirty, setDirty] = useState(false);
  // an action that would drop the draft (switch, create) waits for the person's answer
  const [ask, setAsk] = useState<(() => void) | null>(null);
  const guard = (action: () => void): void => { if (dirty) setAsk(() => action); else action(); };
  const blocker = useLeaveGuard(dirty);

  const list = useQuery({ queryKey: key, queryFn: ({ signal }) => source.list(signal), retry: retryOnce });
  const stale = useCallback(() => { void client.invalidateQueries({ queryKey: key }); }, [client, key]);
  const onSaved = useCallback((row: PageRow) => {
    client.setQueryData<readonly PageRow[]>(key, (cur) => (cur ?? []).map((p) => (p.id === row.id ? row : p)));
    void client.invalidateQueries({ queryKey: key });
  }, [client, key]);

  const pages = list.data ?? [];
  const page = pages.find((p) => p.id === chosen) ?? pages[0];

  let body;
  // a failed refresh keeps the editor and its unpublished edits: the error page is only for a screen that has no data yet
  if (list.data === undefined && list.isError && isApiError(list.error, 'forbidden')) body = <ErrorScreen kind="forbidden" />;
  else if (list.data === undefined && list.isError) body = <ErrorScreen kind="server" error={list.error} headingLevel={2} onRetry={() => { void list.refetch(); }} />;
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
    body = <PageBody key={page.id} source={source} page={page} onSaved={onSaved} onStale={stale} onVerified={stale} onDirtyChange={setDirty} />;
  }

  return (
    <div className="status-page">
      <div className="status-head">
        <h1 className="status-title">{t('title')}</h1>
        {/* The API has no draft or unpublished page: what is saved is public. The tag tells whether the editor holds unpublished edits;
            grey either way (nothing here is a problem). */}
        {page !== undefined && list.data !== undefined && <Tag variant={dirty ? 'outline' : 'neutral'} data-testid="status-published">{t(dirty ? 'tagDirty' : 'tagPublished')}</Tag>}
        {pages.length > 1 && page !== undefined && (
          <Select aria-label={t('pickPage')} className="status-pick" value={page.id} onChange={(e) => { const id = e.target.value; guard(() => { setChosen(id); setDirty(false); }); }}>
            {pages.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </Select>
        )}
        {canEdit && pages.length > 0 && <Button variant="secondary" className="status-add" icon={<Plus size={16} aria-hidden="true" />} onClick={() => { guard(() => { setCreating(true); }); }}>{t('add')}</Button>}
      </div>
      {body}
      {blocker.status === 'blocked' && <LeaveDialog onStay={blocker.reset} onLeave={blocker.proceed} />}
      {ask !== null && <LeaveDialog onStay={() => { setAsk(null); }} onLeave={() => { const go = ask; setAsk(null); go(); }} />}
      {creating && (
        <CreateDialog
          source={source}
          onStale={stale}
          onClose={() => { setCreating(false); }}
          onDone={(row) => {
            setCreating(false);
            setDirty(false);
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
  const demo = import.meta.env.DOZOR_DEMO_DATA;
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
  const demoMode = import.meta.env.DOZOR_DEMO_DATA;
  if (demoMode && demo === null) return null;
  return <StatusView source={demo ?? http} />;
}
