import { Banner } from '@dozor/ui/banner';
import { Field } from '@dozor/ui/field';
import { Select } from '@dozor/ui/select';
import { WarningCircle } from '@phosphor-icons/react/dist/ssr/WarningCircle';
import { useState } from 'react';
import { useFormat } from '../../app/public';
import { useNow, useTeamAction, useTokens } from './data';
import { messages } from './messages';
import { ConfirmDialog, FormDialog, PageLink, ScopePicker, roleLabel } from './parts';
import { ASSIGNABLE_ROLES, type AssignableRole, type EnvScope, type TeamMember, type TeamSource, type TeamToken } from './source';
import { TOKENS_PATH } from './paths';
import type { MemberRecord } from '@dozor/core/config';
import { TOKEN_NAMES_SHOWN, recordOf, tokensAffected } from './rules';


type TokenCheck = { readonly state: 'off' } | { readonly state: 'loading' } | { readonly state: 'failed' } | { readonly state: 'ready'; readonly tokens: readonly TeamToken[] };

/**
 * The tokens `member` created that would lose rights if the member became `after` (null: removed). Read from the token list the tokens
 * page shows (same query, so one request). `after === undefined`: nothing to check yet.
 */
function useTokenCheck(source: TeamSource, member: TeamMember, after: MemberRecord | null | undefined): TokenCheck {
  const enabled = after !== undefined;
  const query = useTokens(source, enabled);
  const now = useNow();
  if (!enabled) return { state: 'off' };
  if (query.isError) return { state: 'failed' };
  if (query.data === undefined) return { state: 'loading' };
  return { state: 'ready', tokens: tokensAffected(member.user_id, query.data, recordOf(member), after, now) };
}

/** Before a step that leaves the member's tokens behind: how many there are and which (acceptance 3). Names only, never any secret. */
function TokenWarning({ check }: { check: TokenCheck }) {
  const t = messages.useT();
  if (check.state === 'off') return null;
  if (check.state === 'loading') return <p role="status" className="team-status dz-text-muted">{t('tokenWarnLoading')}</p>;
  if (check.state === 'failed') {
    return (
      <Banner tone="problem" icon={<WarningCircle size={18} />} title={t('tokenWarnFailed')} action={<PageLink to={TOKENS_PATH}>{t('tokenWarnLink')}</PageLink>} />
    );
  }
  if (check.tokens.length === 0) return null;
  const shown = check.tokens.slice(0, TOKEN_NAMES_SHOWN);
  const rest = check.tokens.length - shown.length;
  return (
    <Banner tone="problem" announce="polite" icon={<WarningCircle size={18} />} title={t('tokenWarnTitle', { count: check.tokens.length })} action={<PageLink to={TOKENS_PATH}>{t('tokenWarnLink')}</PageLink>}>
      <ul className="team-token-names" aria-label={t('tokenWarnTitle', { count: check.tokens.length })}>
        {shown.map((token) => (
          <li key={token.id}>
            <b>{token.name}</b> <span className="dz-text-muted"><TokenUsed token={token} /></span>
          </li>
        ))}
        {rest > 0 && <li className="dz-text-muted">{t('tokenWarnMore', { count: rest })}</li>}
      </ul>
      <p className="team-hint">{t('tokenWarnText')}</p>
    </Banner>
  );
}

function TokenUsed({ token }: { token: TeamToken }) {
  const t = messages.useT();
  const format = useFormat();
  return <>{token.last_used_at === null ? t('tokenNeverUsed') : t('tokenLastUsed', { when: format.relative(token.last_used_at) })}</>;
}

function displayName(member: TeamMember): string {
  return member.name ?? member.email;
}

export function RoleDialog({ source, member, onClose }: { source: TeamSource; member: TeamMember; onClose: () => void }) {
  const t = messages.useT();
  // an owner is never offered a role change (the menu says so); a role this form cannot hold is never preselected as another one
  const assignable = (ASSIGNABLE_ROLES as readonly string[]).includes(member.role);
  const [role, setRole] = useState<AssignableRole>(assignable ? (member.role as AssignableRole) : 'viewer');
  const action = useTeamAction((next: AssignableRole) => source.updateMember(member.user_id, { role: next }), ['members']);
  const changed = role !== member.role;
  const check = useTokenCheck(source, member, changed ? { role, envScope: member.env_scope } : undefined);
  const warned = check.state === 'ready' && check.tokens.length > 0;
  const submit = (): void => {
    if (!assignable) { onClose(); return; }
    if (!changed) { onClose(); return; }
    // a lookup that has not finished must not let the demotion through unseen
    if (check.state === 'loading') return;
    action.run(role).then(onClose, () => undefined);
  };
  return (
    <FormDialog title={t('editRoleTitle', { name: displayName(member) })} submitLabel={warned ? t('demoteConfirm') : t('save')} onSubmit={submit} onClose={onClose} busy={action.pending} error={action.error}>
      <Field label={t('fieldRole')} hint={t('roleHint')}>
        {(control) => (
          <Select {...control} value={role} onChange={(e) => { setRole(e.target.value as AssignableRole); }}>
            {ASSIGNABLE_ROLES.map((r) => <option key={r} value={r}>{roleLabel(t, r)}</option>)}
          </Select>
        )}
      </Field>
      <TokenWarning check={check} />
    </FormDialog>
  );
}

export function ScopeDialog({ source, member, onClose }: { source: TeamSource; member: TeamMember; onClose: () => void }) {
  const t = messages.useT();
  const [scope, setScope] = useState<EnvScope>(member.env_scope);
  const [tried, setTried] = useState(false);
  const action = useTeamAction((next: EnvScope) => source.updateMember(member.user_id, { envScope: next }), ['members']);
  const empty = scope !== null && scope.length === 0;
  const changed = JSON.stringify(scope) !== JSON.stringify(member.env_scope);
  const check = useTokenCheck(source, member, changed && !empty ? { role: member.role, envScope: scope } : undefined);
  const warned = check.state === 'ready' && check.tokens.length > 0;
  const submit = (): void => {
    setTried(true);
    if (empty || check.state === 'loading') return;
    action.run(scope).then(onClose, () => undefined);
  };
  return (
    <FormDialog title={t('editScopeTitle', { name: displayName(member) })} submitLabel={warned ? t('narrowConfirm') : t('save')} onSubmit={submit} onClose={onClose} busy={action.pending} error={action.error}>
      <ScopePicker value={scope} onChange={setScope} error={tried && empty ? t('scopeError') : undefined} />
      <TokenWarning check={check} />
    </FormDialog>
  );
}

export function RemoveDialog({ source, member, onClose }: { source: TeamSource; member: TeamMember; onClose: () => void }) {
  const t = messages.useT();
  const action = useTeamAction((id: string) => source.removeMember(id), ['members', 'invites', 'api-tokens']);
  const check = useTokenCheck(source, member, null);
  const warned = check.state === 'ready' && check.tokens.length > 0;
  return (
    <ConfirmDialog
      title={t('removeTitle', { name: displayName(member) })}
      confirmLabel={warned ? t('removeAnywayConfirm') : t('removeConfirm')}
      busy={action.pending}
      error={action.error}
      onClose={onClose}
      onConfirm={() => {
        if (check.state === 'loading') return;
        action.run(member.user_id).then(onClose, () => undefined);
      }}
    >
      <p>{t('removeText')}</p>
      <TokenWarning check={check} />
    </ConfirmDialog>
  );
}
