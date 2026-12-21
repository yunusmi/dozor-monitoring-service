import { Button } from '@dozor/ui/button';
import { EmptyState } from '@dozor/ui/empty-state';
import { Tag } from '@dozor/ui/tag';
import { CaretRight } from '@phosphor-icons/react/dist/ssr/CaretRight';
import { Plus } from '@phosphor-icons/react/dist/ssr/Plus';
import { Siren } from '@phosphor-icons/react/dist/ssr/Siren';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ErrorScreen, hasRole, isAbort, isApiError, queryKey, useApi, useSession } from '../../app/public';
import { PolicyEditor } from './PolicyEditor';
import { messages } from './messages';
import type { PolicyRow } from './model';
import { createHttpPoliciesSource, type PoliciesSource } from './source';
import './policies.css';

type Mode = { kind: 'list' } | { kind: 'edit'; row: PolicyRow | null };

/**
 * Q-51 item 3 and rbac `policies.view` (reach "shown"): every member may VIEW policies, also one limited to some environments; only an
 * engineer or above WITHOUT a scope limit changes them (`policies.manage`, reach "company"). A limited member gets a read-only view that
 * never asks for the company's people, schedules and channels. An unknown role sees nothing (deny by default).
 */
export function canViewPolicies(role: string | undefined): boolean {
  return hasRole(role, 'viewer');
}

export function canEditPolicies(role: string | undefined, unrestrictedScope: boolean | undefined): boolean {
  return hasRole(role, 'engineer') && unrestrictedScope === true;
}

/** The screen R2. `source` is the explicit parameter of the API (tests and demo bring a fake); `now` is the clock of the simulation. */
export function PoliciesView({ source, now = Date.now }: { source: PoliciesSource; now?: () => number }) {
  const t = messages.useT();
  const { company } = useSession();
  const allowed = canViewPolicies(company?.role);
  const companyData = company?.unrestrictedScope === true;
  const canEdit = canEditPolicies(company?.role, company?.unrestrictedScope);
  const orgId = company?.id ?? '';
  const [mode, setMode] = useState<Mode>({ kind: 'list' });
  // where the focus returns when the editor closes: the item that opened it, or the add button for a new policy
  const opened = useRef<string | null>(null);
  const wasEditing = useRef(false);

  const list = useQuery({
    // a limited member gets only the bindings of the services they see: that answer is cached apart from the full one, so a widened
    // scope never opens the editor over a partial list (the editor's invalidations use the 'list' prefix and reach both)
    queryKey: queryKey({ orgId, envId: null }, 'policies', 'list', companyData ? 'full' : 'scoped'),
    queryFn: ({ signal }) => source.list(signal),
    enabled: allowed,
    // a refusal (4xx) is final; only a flaky network or a 5xx is worth one more try
    retry: (count, error) => !isAbort(error) && !(isApiError(error) && error.status >= 400 && error.status < 500) && count < 1,
  });

  useEffect(() => {
    if (mode.kind === 'edit') { wasEditing.current = true; return; }
    if (!wasEditing.current) return;
    wasEditing.current = false;
    const selector = opened.current === null ? '.policies-add-policy' : '.policies-item';
    const items = [...document.querySelectorAll<HTMLElement>(selector)];
    (items.find((el) => el.dataset['policyId'] === opened.current) ?? items[0])?.focus();
  }, [mode, list.data]);

  if (!allowed) return <ErrorScreen kind="forbidden" />;
  if (mode.kind === 'edit') {
    return <PolicyEditor key={mode.row?.id ?? 'new'} source={source} row={mode.row} canEdit={canEdit} companyData={companyData} now={now} onBack={() => { setMode({ kind: 'list' }); }} />;
  }

  const rows = list.data ?? [];
  let body;
  if (list.isError && isApiError(list.error, 'forbidden')) body = <ErrorScreen kind="forbidden" />;
  else if (list.isError) body = <ErrorScreen kind="server" headingLevel={2} onRetry={() => { void list.refetch(); }} />;
  else if (list.isPending) body = <p role="status" className="policies-quiet dz-text-muted">{t('loading')}</p>;
  else if (rows.length === 0) {
    body = (
      <EmptyState
        icon={<Siren size={30} />}
        titleLevel={2}
        title={t('emptyTitle')}
        description={t('emptyText')}
        action={canEdit ? <Button variant="secondary" onClick={() => { opened.current = null; setMode({ kind: 'edit', row: null }); }}>{t('emptyCta')}</Button> : undefined}
      />
    );
  } else {
    body = (
      <ul className="policies-list" aria-label={t('listLabel')}>
        {rows.map((row) => (
          <li key={row.id}>
            <button type="button" className="policies-item" aria-label={t('openPolicy', { name: row.name })} data-policy-id={row.id} onClick={() => { opened.current = row.id; setMode({ kind: 'edit', row }); }}>
              <span className="policies-item-name">{row.name}</span>
              <span className="policies-item-meta dz-text-muted">
                {t('levelsCount', { count: row.levels.length })} · {row.repeatTimes > 0 ? t('repeatCount', { count: row.repeatTimes }) : t('repeatNone')}
              </span>
              <span className="policies-item-tags">
                <Tag variant="neutral">{row.bindings.length === 0 ? t('bindingsNone') : t('bindingsCount', { count: row.bindings.length })}</Tag>
                {(!canEdit || !row.editable) && <Tag variant="outline">{t('viewOnly')}</Tag>}
              </span>
              <CaretRight size={16} aria-hidden="true" className="policies-item-caret" />
            </button>
          </li>
        ))}
      </ul>
    );
  }

  return (
    <div className="policies-page">
      <div className="policies-head">
        <h1 className="policies-title">{t('title')}</h1>
        <span className="policies-sub dz-text-muted">{t('subtitle')}</span>
        {canEdit && (
          <Button variant="primary" className="policies-add-policy" icon={<Plus size={16} aria-hidden="true" />} onClick={() => { opened.current = null; setMode({ kind: 'edit', row: null }); }}>{t('add')}</Button>
        )}
      </div>
      {body}
    </div>
  );
}

/** In `vite --mode demo` (development only) the screen runs on the fake source: there is no server yet. */
function useDemoSource(): PoliciesSource | null {
  const demo = import.meta.env.DEV && import.meta.env.MODE === 'demo';
  const [source, setSource] = useState<PoliciesSource | null>(null);
  useEffect(() => {
    if (!demo) return;
    void import('./fake').then((m) => { setSource(m.createFakePoliciesSource(m.SAMPLE_POLICIES, m.SAMPLE_DIRECTORY)); });
  }, [demo]);
  return source;
}

export default function PoliciesPage() {
  const api = useApi();
  const { company } = useSession();
  const orgId = company?.id ?? '';
  const http = useMemo(() => createHttpPoliciesSource(api, orgId), [api, orgId]);
  const demo = useDemoSource();
  const demoMode = import.meta.env.DEV && import.meta.env.MODE === 'demo';
  if (demoMode && demo === null) return null;
  return <PoliciesView source={demo ?? http} />;
}
