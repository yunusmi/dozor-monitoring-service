import { canRemoveEnvironment } from '@dozor/core/config';
import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { EmptyState } from '@dozor/ui/empty-state';
import { Tag } from '@dozor/ui/tag';
import { Copy } from '@phosphor-icons/react/dist/ssr/Copy';
import { PencilSimple } from '@phosphor-icons/react/dist/ssr/PencilSimple';
import { Plus } from '@phosphor-icons/react/dist/ssr/Plus';
import { Stack } from '@phosphor-icons/react/dist/ssr/Stack';
import { Archive } from '@phosphor-icons/react/dist/ssr/Archive';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useApi, useSession } from '../../app/public';
import { ArchiveSection } from './ArchiveSection';
import { CopyDialog } from './CopyDialog';
import { DeleteDialog } from './DeleteDialog';
import { NameDialog } from './NameDialog';
import { messages } from './messages';
import { rightsOf } from './names';
import { createHttpEnvironmentsSource, type EnvironmentRow, type EnvironmentsSource } from './source';
import { useEnvironmentList } from './useEnvironments';
import './environments.css';

type Dialogs =
  | { kind: 'create' }
  | { kind: 'rename'; env: EnvironmentRow }
  | { kind: 'delete'; env: EnvironmentRow }
  | { kind: 'copy'; sourceId: string };

/** Production is mandatory (BUSINESS_LOGIC 1): it is not offered for deletion. Core recognises it by the key (`prod`, `production`). */
const isProduction = (env: EnvironmentRow): boolean => !canRemoveEnvironment(env);

/** S1. `source` is the explicit parameter of the API: tests and previews bring a fake, the app brings the HTTP one. */
export function EnvironmentsView({ source }: { source: EnvironmentsSource }) {
  const t = messages.useT();
  const { company } = useSession();
  const rights = rightsOf(company);
  const { result, rows, all, limited } = useEnvironmentList(source);
  const [dialog, setDialog] = useState<Dialogs | null>(null);
  const [notice, setNotice] = useState('');
  const heading = useRef<HTMLHeadingElement>(null);
  const [focusHeading, setFocusHeading] = useState(0);

  // the opener of a delete dialog is gone with its row: the heading is the next honest place for the focus
  useEffect(() => {
    if (focusHeading > 0) heading.current?.focus();
  }, [focusHeading]);

  const close = (): void => { setDialog(null); };
  const done = (text: string): void => { setDialog(null); setNotice(text); };

  const failed = result.isError;
  const loading = result.isPending;
  const canCopy = rights.canManage && rows.length > 0;

  return (
    <div className="env-page">
      <header className="env-head">
        <div className="env-head-text">
          <h1 ref={heading} tabIndex={-1} className="env-heading">{t('title')}</h1>
          <p className="env-quiet">{t('lead')}</p>
        </div>
        {rights.canManage && !loading && !failed && (
          <div className="env-head-actions">
            {canCopy && <Button variant="secondary" icon={<Copy size={16} />} onClick={() => { setDialog({ kind: 'copy', sourceId: rows[0]?.id ?? '' }); }}>{t('copyEnv')}</Button>}
            <Button variant="primary" icon={<Plus size={16} />} onClick={() => { setDialog({ kind: 'create' }); }}>{t('newEnv')}</Button>
          </div>
        )}
      </header>

      <div role="status" className="env-notice">{notice}</div>

      {!rights.canManage && !loading && !failed && <p className="env-quiet">{limited ? t('limitedNote') : t('readOnlyNote')}</p>}

      {loading && <p className="env-quiet" role="status" aria-busy="true">{t('loading')}</p>}

      {failed && (
        <Banner
          tone="notice"
          icon={<Warning size={20} />}
          title={t('errorTitle')}
          announce="assertive"
          action={<Button variant="ghost" onClick={() => { void result.refetch(); }}>{t('retry')}</Button>}
        >
          {t('errorText')}
        </Banner>
      )}

      {!loading && !failed && rows.length === 0 && (
        <EmptyState
          className="env-empty"
          icon={<Stack size={30} />}
          title={t('emptyTitle')}
          description={rights.canManage ? t('emptyText') : t('emptyNoRight')}
          action={rights.canManage ? <Button variant="secondary" onClick={() => { setDialog({ kind: 'create' }); }}>{t('newEnv')}</Button> : undefined}
        />
      )}

      {!loading && !failed && rows.length > 0 && (
        <ul className="env-list" aria-label={t('listLabel')}>
          {rows.map((env) => {
            const parent = env.copied_from === null ? undefined : all.find((e) => e.id === env.copied_from);
            return (
              <li key={env.id} className="env-row">
                <div className="env-row-main">
                  <span className="env-row-name">{env.name}</span>
                  <span className="env-row-key env-mono">{t('keyPrefix')}: {env.key}</span>
                  {parent !== undefined && <span className="env-quiet">{t('copiedFrom', { name: parent.name })}</span>}
                </div>
                <div className="env-row-meta">
                  {env.summary === null ? (
                    <span className="env-quiet">{t('noSummary')}</span>
                  ) : (
                    <>
                      <span>{t('services', { count: env.summary.services })}</span>
                      <span>{t('checks', { count: env.summary.checks })}</span>
                      {env.summary.openIncidents > 0 && <Tag variant="accent">{t('openIncidents', { count: env.summary.openIncidents })}</Tag>}
                    </>
                  )}
                </div>
                {rights.canManage && (
                  <div className="env-row-actions">
                    <Button variant="ghost" icon={<Copy size={16} />} aria-label={t('rowCopyLabel', { name: env.name })} onClick={() => { setDialog({ kind: 'copy', sourceId: env.id }); }}>{t('rowCopy')}</Button>
                    <Button variant="ghost" icon={<PencilSimple size={16} />} aria-label={t('rowRenameLabel', { name: env.name })} onClick={() => { setDialog({ kind: 'rename', env }); }}>{t('rowRename')}</Button>
                    {!isProduction(env) && (
                      <Button variant="ghost" icon={<Archive size={16} />} aria-label={t('rowDeleteLabel', { name: env.name })} onClick={() => { setDialog({ kind: 'delete', env }); }}>{t('rowDelete')}</Button>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {rights.canManage && !loading && !failed && <ArchiveSection source={source} onRestored={(env) => { setNotice(t('restored', { name: env.name })); }} />}

      {/* every dialog is mounted only while open: each opening is a fresh form and a fresh Idempotency-Key */}
      {rights.canManage && dialog?.kind === 'create' && (
        <NameDialog mode="create" source={source} existing={all} onClose={close} onDone={(env) => { done(t('created', { name: env.name })); }} />
      )}
      {rights.canManage && dialog?.kind === 'rename' && (
        <NameDialog mode="rename" source={source} existing={all} target={dialog.env} onClose={close} onDone={(env) => { done(t('renamed', { name: env.name })); }} />
      )}
      {rights.canManage && dialog?.kind === 'delete' && (
        <DeleteDialog
          source={source}
          target={dialog.env}
          onClose={close}
          onDone={() => { done(t('deleted', { name: dialog.env.name })); setFocusHeading((n) => n + 1); }}
        />
      )}
      {rights.canManage && dialog?.kind === 'copy' && (
        <CopyDialog source={source} sources={rows} existing={all} initialSourceId={dialog.sourceId} onClose={close} onDone={(env) => { done(t('copied', { name: env.name })); }} />
      )}
    </div>
  );
}

// Demo data (import.meta.env.DOZOR_DEMO_DATA, app/demo/env.d.ts: `vite --mode demo` or the public demo build) has no API: the fake source is loaded instead; a production build drops the branch and the import.

function DemoPage() {
  const [source, setSource] = useState<EnvironmentsSource | null>(null);
  useEffect(() => {
    let alive = true;
    void import('./fake').then((m) => { if (alive) setSource(m.createFakeEnvironmentsSource()); });
    return () => { alive = false; };
  }, []);
  return source === null ? null : <EnvironmentsView source={source} />;
}

function HttpPage() {
  const api = useApi();
  const source = useMemo(() => createHttpEnvironmentsSource(api), [api]);
  return <EnvironmentsView source={source} />;
}

export default function EnvironmentsPage() {
  return import.meta.env.DOZOR_DEMO_DATA ? <DemoPage /> : <HttpPage />;
}
