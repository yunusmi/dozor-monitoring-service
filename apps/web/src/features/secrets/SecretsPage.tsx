import { Button } from '@dozor/ui/button';
import { EmptyState } from '@dozor/ui/empty-state';
import { Table, Td, Th } from '@dozor/ui/table';
import { Tag } from '@dozor/ui/tag';
import { ArrowsClockwise } from '@phosphor-icons/react/dist/ssr/ArrowsClockwise';
import { Info } from '@phosphor-icons/react/dist/ssr/Info';
import { LockKey } from '@phosphor-icons/react/dist/ssr/LockKey';
import { Plus } from '@phosphor-icons/react/dist/ssr/Plus';
import { Trash } from '@phosphor-icons/react/dist/ssr/Trash';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { ErrorScreen, hasRole, isAbort, isApiError, queryKey, useApi, useFormat, useSession } from '../../app/public';
import { CreateDialog, DeleteDialog, RotateDialog, type EnvOption } from './Dialogs';
import { messages } from './messages';
import { typeIcon, typeLabelKey } from './present';
import { createHttpSecretsSource, type SecretRow, type SecretsSource } from './source';
import './secrets.css';

type Dialog = { kind: 'create' } | { kind: 'rotate'; secret: SecretRow } | { kind: 'delete'; secret: SecretRow } | null;

/** BUSINESS_LOGIC 1: secrets are for owner and admin; a member limited to some environments may not manage company-level secrets (Q-51). Unknown role: no. */
export function canManageSecrets(role: string | undefined, unrestrictedScope: boolean | undefined): boolean {
  return hasRole(role, 'admin') && unrestrictedScope === true;
}

/** The screen S6. `source` is the explicit parameter of the API (tests and demo bring a fake). */
export function SecretsView({ source }: { source: SecretsSource }) {
  const t = messages.useT();
  const format = useFormat();
  const client = useQueryClient();
  const { company } = useSession();
  const allowed = canManageSecrets(company?.role, company?.unrestrictedScope);
  const orgId = company?.id ?? '';
  const envs = useMemo<readonly EnvOption[]>(() => (company?.environments ?? []).map((e) => ({ id: e.id, name: e.name })), [company]);
  const envName = useMemo(() => new Map(envs.map((e) => [e.id, e.name])), [envs]);
  const key = queryKey({ orgId, envId: null }, 'secrets', 'list');

  const [dialog, setDialog] = useState<Dialog>(null);
  const [notice, setNotice] = useState('');

  const list = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => source.list(signal),
    enabled: allowed,
    // a refusal (4xx) is final; only a flaky network or a 5xx is worth one more try
    retry: (count, error) => !isAbort(error) && !(isApiError(error) && error.status >= 400 && error.status < 500) && count < 1,
  });

  const stale = (): void => { void client.invalidateQueries({ queryKey: key }); };

  const finish = (text: string): void => {
    setDialog(null);
    setNotice(text);
    void client.invalidateQueries({ queryKey: key });
  };

  if (!allowed) return <ErrorScreen kind="forbidden" />;

  const rows = list.data ?? [];
  const envsText = (row: SecretRow): string => {
    if (row.valueEnvIds.length === 0) return t('envNone');
    const known = row.valueEnvIds.flatMap((id) => (id === null ? [] : [envName.get(id)]));
    const names = known.filter((n): n is string => n !== undefined);
    const hidden = known.length - names.length;
    const own = [...names, ...(hidden > 0 ? [t('envUnknown', { count: hidden })] : [])].join(' · ');
    // a default value AND own values per environment: say both
    if (row.valueEnvIds.includes(null)) return own === '' ? t('envDefault') : `${t('envDefault')} + ${own}`;
    return own;
  };

  let body;
  if (list.isError && isApiError(list.error, 'forbidden')) body = <ErrorScreen kind="forbidden" />;
  else if (list.isError) body = <ErrorScreen kind="server" headingLevel={2} onRetry={() => { void list.refetch(); }} />;
  else if (list.isPending) body = <p role="status" className="secrets-quiet dz-text-muted">{t('loading')}</p>;
  else if (rows.length === 0) {
    body = (
      <EmptyState
        icon={<LockKey size={30} />}
        titleLevel={2}
        title={t('emptyTitle')}
        description={t('emptyText')}
        action={<Button variant="secondary" onClick={() => { setDialog({ kind: 'create' }); }}>{t('emptyCta')}</Button>}
      />
    );
  } else {
    body = (
      <div className="secrets-scroll">
        <Table caption={t('tableCaption')} className="secrets-table">
          <thead>
            <tr>
              <Th>{t('colName')}</Th>
              <Th>{t('colType')}</Th>
              <Th>{t('colUsed')}</Th>
              <Th>{t('colEnvs')}</Th>
              <Th>{t('colUpdated')}</Th>
              <Th><span className="dz-sr-only">{t('colActions')}</span></Th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id}>
                <Td>
                  <span className="secrets-name">
                    <span className="secrets-icon">{typeIcon(row.type)}</span>
                    <span className="secrets-mono">{row.name}</span>
                  </span>
                </Td>
                <Td><Tag variant="neutral">{t(typeLabelKey(row.type))}</Tag></Td>
                <Td className="secrets-meta">{row.usedBy.length === 0 ? <span className="dz-text-muted">{t('usedNone')}</span> : t('usedChecks', { count: row.usedBy.length })}</Td>
                <Td className="secrets-meta">{envsText(row)}</Td>
                <Td className="secrets-meta dz-text-muted">{format.date(row.updatedAt, { day: 'numeric', month: 'short' })}</Td>
                <Td>
                  <span className="secrets-actions">
                    <Button variant="ghost" icon={<ArrowsClockwise size={16} aria-hidden="true" />} aria-label={t('rotateFor', { name: row.name })} onClick={() => { setDialog({ kind: 'rotate', secret: row }); }}>
                      <span className="secrets-action-text">{t('rotate')}</span>
                    </Button>
                    <Button variant="ghost" icon={<Trash size={16} aria-hidden="true" />} aria-label={t('removeFor', { name: row.name })} onClick={() => { setDialog({ kind: 'delete', secret: row }); }}>
                      <span className="secrets-action-text">{t('remove')}</span>
                    </Button>
                  </span>
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      </div>
    );
  }

  return (
    <div className="secrets-page">
      <div className="secrets-head">
        <h1 className="secrets-title">{t('title')}</h1>
        <span className="secrets-sub dz-text-muted">{t('subtitle')}</span>
        <Button variant="primary" className="secrets-add" icon={<Plus size={16} aria-hidden="true" />} onClick={() => { setDialog({ kind: 'create' }); }}>{t('add')}</Button>
      </div>
      <p role="status" className="dz-sr-only secrets-notice">{notice}</p>
      {body}
      <p className="secrets-note">
        <Info size={18} aria-hidden="true" />
        <span>{t('note')}</span>
      </p>
      {dialog?.kind === 'create' && (
        <CreateDialog onStale={stale} source={source} envs={envs} onClose={() => { setDialog(null); }} onDone={(row) => { finish(t('saved', { name: row.name })); }} />
      )}
      {dialog?.kind === 'rotate' && (
        <RotateDialog onStale={stale} source={source} secret={dialog.secret} envs={envs} onClose={() => { setDialog(null); }} onDone={finish} />
      )}
      {dialog?.kind === 'delete' && (
        <DeleteDialog onStale={stale} source={source} secret={dialog.secret} onClose={() => { setDialog(null); }} onDone={() => { finish(t('removed', { name: dialog.secret.name })); }} />
      )}
    </div>
  );
}

/** In `vite --mode demo` (development only) the screen runs on the fake source: there is no server yet. */
function useDemoSource(): SecretsSource | null {
  const demo = import.meta.env.DEV && import.meta.env.MODE === 'demo';
  const [source, setSource] = useState<SecretsSource | null>(null);
  useEffect(() => {
    if (!demo) return;
    void import('./fake').then((m) => { setSource(m.createFakeSecretsSource(m.SAMPLE_SECRETS)); });
  }, [demo]);
  return source;
}

export default function SecretsPage() {
  const api = useApi();
  const http = useMemo(() => createHttpSecretsSource(api), [api]);
  const demo = useDemoSource();
  const demoMode = import.meta.env.DEV && import.meta.env.MODE === 'demo';
  if (demoMode && demo === null) return null;
  return <SecretsView source={demo ?? http} />;
}
