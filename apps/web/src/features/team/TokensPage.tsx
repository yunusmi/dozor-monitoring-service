import { Button } from '@dozor/ui/button';
import { Checkbox } from '@dozor/ui/checkbox';
import { CodeBlock } from '@dozor/ui/code-block';
import { Dialog } from '@dozor/ui/dialog';
import { EmptyState } from '@dozor/ui/empty-state';
import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { Select } from '@dozor/ui/select';
import { Table, Td, Th } from '@dozor/ui/table';
import { Tag } from '@dozor/ui/tag';
import { Key } from '@phosphor-icons/react/dist/ssr/Key';
import { Plus } from '@phosphor-icons/react/dist/ssr/Plus';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { useState } from 'react';
import { queryKey, useActionKey, useFormat } from '../../app/public';
import { useActor, useMembers, useNow, useTeamAction, useTokens, useTeamScope } from './data';
import { useTeamSource } from './useTeamSource';
import { messages, type TeamT } from './messages';
import { ActionError, ConfirmDialog, QueryState, ScopePicker, mayHaveBeenApplied, useScopeText } from './parts';
import { canManageTeam, tokenIsActive } from './rules';
import { API_TOKEN_SCOPES, type ApiTokenScope, type EnvScope, type TeamSource, type TeamToken } from './source';
import { useQueryClient } from '@tanstack/react-query';
import './team.css';

const SCOPE_TEXT = {
  'checks:write': 'scopeChecksWrite',
  'deploys:write': 'scopeDeploysWrite',
  'heartbeat:write': 'scopeHeartbeatWrite',
  'incidents:read': 'scopeIncidentsRead',
  'incidents:write': 'scopeIncidentsWrite',
  'metrics:read': 'scopeMetricsRead',
  'services:write': 'scopeServicesWrite',
} as const satisfies Record<ApiTokenScope, Parameters<TeamT>[0]>;

const NAME_MAX = 120;
const DAY = 86_400_000;
const EXPIRIES = [
  { id: '30', days: 30, label: 'expiry30' },
  { id: '90', days: 90, label: 'expiry90' },
  { id: '365', days: 365, label: 'expiry365' },
  { id: 'never', days: null, label: 'expiryNever' },
] as const;
type ExpiryId = (typeof EXPIRIES)[number]['id'];

/**
 * The one place where a token value lives. It is held in the state of this dialog only: not in a query, not in a mutation (both would
 * keep it in the cache), not in the URL, storage or any log. Closing the dialog unmounts it and the value is gone.
 */
function TokenReveal({ value, onClose }: { value: string; onClose: () => void }) {
  const t = messages.useT();
  // a stray Escape must not lose the token: it only reminds; the "Done" button is the one way out
  const [reminded, setReminded] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  return (
    <Dialog
      open
      onClose={() => { setReminded(true); }}
      dismissOnBackdrop={false}
      title={t('revealTitle')}
      actions={<Button variant="primary" onClick={onClose}>{t('revealDone')}</Button>}
    >
      <p className="team-reveal-warning" role="alert">
        <Warning size={16} aria-hidden="true" /> {t('revealWarning')}
      </p>
      <CodeBlock code={value} label={t('revealLabel')} copyLabel={t('copy')} copiedLabel={t('copied')} onCopyError={() => { setCopyFailed(true); }} />
      {copyFailed && <p role="alert" className="team-hint">{t('copyFailed')}</p>}
      {reminded && <p role="status" className="team-hint">{t('revealEscape')}</p>}
    </Dialog>
  );
}

/** Form, then (after the server answered) the reveal. The answer never leaves this component. */
function CreateTokenFlow({ source, onClose }: { source: TeamSource; onClose: () => void }) {
  const t = messages.useT();
  const client = useQueryClient();
  const teamScope = useTeamScope();
  const { key, settle } = useActionKey();
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<readonly ApiTokenScope[]>([]);
  const [envScope, setEnvScope] = useState<EnvScope>(null);
  const [expiry, setExpiry] = useState<ExpiryId>('365');
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [value, setValue] = useState<string | null>(null);

  if (value !== null) return <TokenReveal value={value} onClose={onClose} />;

  const trimmed = name.trim();
  const nameError = trimmed === '' ? 'empty' : trimmed.length > NAME_MAX ? 'long' : null;
  const scopesEmpty = scopes.length === 0;
  const envEmpty = envScope !== null && envScope.length === 0;
  const submit = (): void => {
    setTouched(true);
    if (nameError !== null || scopesEmpty || envEmpty || busy) return;
    const days = EXPIRIES.find((e) => e.id === expiry)?.days ?? null;
    setBusy(true);
    setError(null);
    source
      .createToken({ name: trimmed, scopes, envScope, expiresAt: days === null ? null : new Date(Date.now() + days * DAY).toISOString() }, key())
      .then(
        (issued) => {
          settle();
          setValue(issued.value);
          setBusy(false);
          // the list shows the prefix only; ask for it again, the value is not in anything the cache can see
          void client.invalidateQueries({ queryKey: queryKey(teamScope, 'api-tokens') });
        },
        (e: unknown) => {
          settle(e);
          setBusy(false);
          setError(e);
          // the answer may have been lost after the token was made: the list tells
          void client.invalidateQueries({ queryKey: queryKey(teamScope, 'api-tokens') });
        },
      );
  };
  const formId = 'team-create-token';
  return (
    <Dialog
      open
      onClose={busy ? () => undefined : onClose}
      dismissOnBackdrop={false}
      title={t('createTokenTitle')}
      actions={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>{t('cancel')}</Button>
          <Button variant="primary" type="submit" form={formId} loading={busy}>{t('createTokenConfirm')}</Button>
        </>
      }
    >
      <form id={formId} className="team-form" noValidate onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <Field label={t('fieldName')} hint={t('nameHint')} required error={touched && nameError !== null ? (nameError === 'empty' ? t('nameEmpty') : t('nameTooLong', { count: NAME_MAX })) : undefined}>
          {(control) => <Input {...control} autoComplete="off" value={name} onChange={(e) => { setName(e.target.value); }} />}
        </Field>
        <fieldset className="team-fieldset" aria-describedby={touched && scopesEmpty ? 'team-scopes-error' : undefined}>
          <legend>{t('fieldScopes')}</legend>
          {API_TOKEN_SCOPES.map((scope) => (
            <Checkbox
              key={scope}
              label={<span className="team-scope-row"><code>{scope}</code> <span className="dz-text-muted">{t(SCOPE_TEXT[scope])}</span></span>}
              checked={scopes.includes(scope)}
              onChange={(e) => { setScopes(e.target.checked ? [...scopes, scope] : scopes.filter((s) => s !== scope)); }}
            />
          ))}
          {touched && scopesEmpty && <div id="team-scopes-error" className="dz-field-error" role="alert"><span>{t('scopesError')}</span></div>}
        </fieldset>
        <ScopePicker value={envScope} onChange={setEnvScope} error={touched && envEmpty ? t('scopeError') : undefined} />
        <Field label={t('fieldExpiry')} hint={expiry === 'never' ? t('expiryNeverHint') : undefined}>
          {(control) => (
            <Select {...control} value={expiry} onChange={(e) => { setExpiry(e.target.value as ExpiryId); }}>
              {EXPIRIES.map((e) => <option key={e.id} value={e.id}>{t(e.label)}</option>)}
            </Select>
          )}
        </Field>
        <ActionError error={error} maybe={mayHaveBeenApplied(error) ? t('tokenMaybeCreated') : undefined} />
      </form>
    </Dialog>
  );
}

function TokenRow({ token, creator, now, onRevoke }: { token: TeamToken; creator: string | null; now: number; onRevoke: (token: TeamToken) => void }) {
  const t = messages.useT();
  const format = useFormat();
  const scopeText = useScopeText();
  const active = tokenIsActive(token, now);
  return (
    <tr>
      <Td>
        <span className="team-name">{token.name}</span>
        <span className="team-sub team-mono dz-text-muted">{t('tokenMask', { prefix: token.prefix })}</span>
        {creator === null ? <span className="team-sub"><Tag variant="outline">{t('notWorking')}</Tag> {t('creatorLeft')}</span> : <span className="team-sub dz-text-muted">{t('createdBy', { name: creator })}</span>}
      </Td>
      <Td>
        <span className="team-tags">{token.scopes.map((s) => <Tag key={s} variant="neutral" className="team-scope-tag">{s}</Tag>)}</span>
        <span className="team-sub dz-text-muted">{scopeText(token.env_scope)}</span>
      </Td>
      <Td className="dz-text-muted">{token.last_used_at === null ? t('tokenNeverUsed') : format.relative(token.last_used_at)}</Td>
      <Td>
        {token.expires_at === null ? <span className="dz-text-muted">{t('noExpiry')}</span> : active ? <span className="dz-text-muted">{t('expiresOn', { date: format.date(token.expires_at) })}</span> : <Tag variant="outline">{t('expiredBadge')}</Tag>}
      </Td>
      <Td className="team-actions">
        <Button variant="ghost" aria-label={t('tokenRevokeFor', { name: token.name })} onClick={() => { onRevoke(token); }}>{t('tokenRevoke')}</Button>
      </Td>
    </tr>
  );
}

function RevokeTokenDialog({ source, token, onClose, onDone }: { source: TeamSource; token: TeamToken; onClose: () => void; onDone: (message: string) => void }) {
  const t = messages.useT();
  const action = useTeamAction(() => source.revokeToken(token.id), ['api-tokens']);
  return (
    <ConfirmDialog
      title={t('revokeTokenTitle', { name: token.name })}
      confirmLabel={t('revokeTokenConfirm')}
      busy={action.pending}
      error={action.error}
      onClose={onClose}
      onConfirm={() => { action.run().then(() => { onDone(t('revokeTokenDone', { name: token.name })); onClose(); }, () => undefined); }}
    >
      <p>{t('revokeTokenText')}</p>
    </ConfirmDialog>
  );
}

/** The API tokens of the company (T2 of the mockups). Owner and admin only: for anybody else nothing is requested and nothing is offered. */
export function TokensView({ source }: { source: TeamSource }) {
  const t = messages.useT();
  const actor = useActor();
  const allowed = canManageTeam(actor);
  const tokens = useTokens(source, allowed);
  const members = useMembers(source, allowed);
  const now = useNow();
  const [creating, setCreating] = useState(false);
  const [revoking, setRevoking] = useState<TeamToken | null>(null);
  const [notice, setNotice] = useState('');
  const names = new Map((members.data ?? []).map((m) => [m.user_id, m.name ?? m.email]));
  const list = tokens.data ?? [];

  return (
    <div className="team-page team-page-narrow">
      <header className="team-head">
        <h1 className="team-h1">{t('tokensTitle')}</h1>
        {allowed && tokens.data !== undefined && <span className="team-count dz-text-muted">{t('tokensCount', { count: list.length })}</span>}
        {allowed && (
          <Button className="team-head-action" variant="primary" icon={<Plus size={16} aria-hidden="true" />} onClick={() => { setCreating(true); }}>{t('newToken')}</Button>
        )}
      </header>
      <p role="status" className="team-notice">{notice}</p>
      {!allowed ? (
        <EmptyState icon={<Key size={30} />} title={t('tokensTitle')} description={t('tokensForbidden')} />
      ) : (
        <QueryState query={tokens}>
          {list.length === 0 ? (
            <EmptyState
              icon={<Key size={30} />}
              title={t('tokensEmptyTitle')}
              description={t('tokensEmptyText')}
              action={<Button variant="secondary" onClick={() => { setCreating(true); }}>{t('newToken')}</Button>}
            />
          ) : (
            <div className="team-scroll" role="region" aria-label={t('tokensTitle')} tabIndex={0}>
              <Table className="team-table" caption={t('tokensTitle')}>
                <thead>
                  <tr>
                    <Th>{t('colToken')}</Th>
                    <Th>{t('colScopes')}</Th>
                    <Th>{t('colUsed')}</Th>
                    <Th>{t('colTokenExpires')}</Th>
                    <Th><span className="dz-sr-only">{t('colActions')}</span></Th>
                  </tr>
                </thead>
                <tbody>
                  {list.map((tok) => (
                    <TokenRow key={tok.id} token={tok} now={now} creator={tok.created_by === null ? null : (names.get(tok.created_by) ?? t('creatorUnknown'))} onRevoke={setRevoking} />
                  ))}
                </tbody>
              </Table>
            </div>
          )}
        </QueryState>
      )}
      {creating && <CreateTokenFlow source={source} onClose={() => { setCreating(false); }} />}
      {revoking !== null && <RevokeTokenDialog source={source} token={revoking} onClose={() => { setRevoking(null); }} onDone={setNotice} />}
    </div>
  );
}

export default function TokensPage() {
  const source = useTeamSource();
  return source === null ? null : <TokensView source={source} />;
}
