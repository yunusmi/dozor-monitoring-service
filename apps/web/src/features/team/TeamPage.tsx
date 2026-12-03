import { Avatar } from '@dozor/ui/avatar';
import { Button } from '@dozor/ui/button';
import { EmptyState } from '@dozor/ui/empty-state';
import { Menu, type MenuEntry } from '@dozor/ui/menu';
import { Table, Td, Th } from '@dozor/ui/table';
import { Tag } from '@dozor/ui/tag';
import { DotsThree } from '@phosphor-icons/react/dist/ssr/DotsThree';
import { UserPlus } from '@phosphor-icons/react/dist/ssr/UserPlus';
import { Users } from '@phosphor-icons/react/dist/ssr/Users';
import { useMemo, useState } from 'react';
import { useFormat, useSession } from '../../app/public';
import { useActor, useInvites, useMembers, useNow } from './data';
import { createDefaultSource } from './defaultSource';
import { InviteDialog, ResendDialog, RevokeInviteDialog } from './InviteDialogs';
import { RemoveDialog, RoleDialog, ScopeDialog } from './MemberDialogs';
import { messages, type TeamT } from './messages';
import { QueryState, RoleTag, denialText, useScopeText } from './parts';
import { canManageTeam, hasMenu, inviteState, memberVerdicts, type MemberVerdicts, type Verdict } from './rules';
import type { TeamInvite, TeamMember, TeamSource } from './source';
import { useApi } from '../../app/public';
import './team.css';

type Dialog =
  | { readonly kind: 'invite' }
  | { readonly kind: 'role' | 'scope' | 'remove'; readonly member: TeamMember }
  | { readonly kind: 'resend' | 'revoke'; readonly invite: TeamInvite };

const ROLE_CARD = [
  ['roleOwner', 'roleOwnerDesc'],
  ['roleAdmin', 'roleAdminDesc'],
  ['roleEngineer', 'roleEngineerDesc'],
  ['roleViewer', 'roleViewerDesc'],
] as const;

function menuEntries(t: TeamT, v: MemberVerdicts, open: (kind: 'role' | 'scope' | 'remove') => void): MenuEntry[] {
  const item = (id: string, label: string, verdict: Verdict, kind: 'role' | 'scope' | 'remove', danger = false): MenuEntry => ({
    id,
    // an action that is not allowed stays visible with the reason (BUSINESS_LOGIC 1: "disabled with a reason")
    label: verdict.allowed ? label : `${label} · ${denialText(t, verdict.reason)}`,
    disabled: !verdict.allowed,
    danger,
    onSelect: () => { open(kind); },
  });
  return [
    item('role', t('actionRole'), v.changeRole, 'role'),
    item('scope', t('actionScope'), v.changeScope, 'scope'),
    { id: 'sep', type: 'separator' },
    item('remove', t('actionRemove'), v.remove, 'remove', true),
  ];
}

function MemberRow({ member, members, onOpen }: { member: TeamMember; members: readonly TeamMember[]; onOpen: (dialog: Dialog) => void }) {
  const t = messages.useT();
  const actor = useActor();
  const scopeText = useScopeText();
  const verdicts = memberVerdicts(actor, member, members);
  const name = member.name ?? member.email;
  const self = member.user_id === actor.userId;
  return (
    <tr>
      <Td>
        <span className="team-person">
          <Avatar name={name} tone={self ? 'accent' : 'neutral'} decorative />
          <span className="team-person-text">
            <span className="team-name">{name}{self && <span className="dz-text-muted"> ({t('you')})</span>}</span>
            <span className="team-sub dz-text-muted">{member.email}</span>
          </span>
        </span>
      </Td>
      <Td><RoleTag role={member.role} /></Td>
      <Td className="team-scope">{scopeText(member.env_scope)}</Td>
      <Td className="team-teams dz-text-muted">{member.teams.length === 0 ? t('noTeams') : member.teams.join(', ')}</Td>
      <Td><span className="dz-text-muted">{t('statusActive')}</span></Td>
      <Td className="team-actions">
        {hasMenu(verdicts) && (
          <Menu
            align="end"
            label={t('rowActions', { name })}
            trigger={<DotsThree size={20} aria-hidden="true" />}
            items={menuEntries(t, verdicts, (kind) => { onOpen({ kind, member }); })}
          />
        )}
      </Td>
    </tr>
  );
}

function MembersTable({ members, onOpen }: { members: readonly TeamMember[]; onOpen: (dialog: Dialog) => void }) {
  const t = messages.useT();
  if (members.length === 0) {
    return <EmptyState icon={<Users size={30} />} title={t('membersEmptyTitle')} description={t('membersEmptyText')} />;
  }
  return (
    <div className="team-scroll" role="region" aria-label={t('membersTitle')} tabIndex={0}>
      <Table className="team-table" caption={t('membersTitle')}>
        <thead>
          <tr>
            <Th>{t('colMember')}</Th>
            <Th>{t('colRole')}</Th>
            <Th>{t('colScope')}</Th>
            <Th>{t('colTeams')}</Th>
            <Th>{t('colStatus')}</Th>
            <Th><span className="dz-sr-only">{t('colActions')}</span></Th>
          </tr>
        </thead>
        <tbody>
          {members.map((m) => <MemberRow key={m.user_id} member={m} members={members} onOpen={onOpen} />)}
        </tbody>
      </Table>
    </div>
  );
}

function InviteRow({ invite, now, onOpen }: { invite: TeamInvite; now: number; onOpen: (dialog: Dialog) => void }) {
  const t = messages.useT();
  const format = useFormat();
  const scopeText = useScopeText();
  const expired = inviteState(invite, now) === 'expired';
  return (
    <tr>
      <Td><span className="team-name">{invite.email}</span></Td>
      <Td><RoleTag role={invite.role} /></Td>
      <Td className="team-scope">{scopeText(invite.env_scope)}</Td>
      <Td>
        {/* an expired link is marked by a word and an outline, not by colour alone */}
        <Tag variant={expired ? 'outline' : 'neutral'}>{expired ? t('inviteExpired') : t('invitePending')}</Tag>
        <span className="team-sub dz-text-muted"> {expired ? t('inviteExpiredOn', { date: format.date(invite.expires_at) }) : t('inviteExpiresOn', { date: format.date(invite.expires_at) })}</span>
      </Td>
      <Td className="team-actions team-actions-row">
        <Button variant="ghost" aria-label={`${t('inviteResend')}: ${invite.email}`} onClick={() => { onOpen({ kind: 'resend', invite }); }}>{t('inviteResend')}</Button>
        <Button variant="ghost" aria-label={`${t('inviteRevoke')}: ${invite.email}`} onClick={() => { onOpen({ kind: 'revoke', invite }); }}>{t('inviteRevoke')}</Button>
      </Td>
    </tr>
  );
}

function InvitesSection({ source, onOpen }: { source: TeamSource; onOpen: (dialog: Dialog) => void }) {
  const t = messages.useT();
  const invites = useInvites(source, true);
  const now = useNow();
  const open = (invites.data ?? []).filter((i) => inviteState(i, now) !== 'accepted');
  return (
    <section className="team-section" aria-labelledby="team-invites-title">
      <h2 id="team-invites-title" className="team-h2">
        {t('invitesTitle')}
        {invites.data !== undefined && <span className="team-count dz-text-muted">{t('invitesCount', { count: open.length })}</span>}
      </h2>
      <QueryState query={invites}>
        {open.length === 0 ? (
          <EmptyState icon={<UserPlus size={30} />} titleLevel={3} title={t('invitesEmpty')} description={t('invitesEmptyText')} />
        ) : (
          <div className="team-scroll" role="region" aria-label={t('invitesTitle')} tabIndex={0}>
            <Table className="team-table" caption={t('invitesTitle')}>
              <thead>
                <tr>
                  <Th>{t('colEmail')}</Th>
                  <Th>{t('colRole')}</Th>
                  <Th>{t('colScope')}</Th>
                  <Th>{t('colExpires')}</Th>
                  <Th><span className="dz-sr-only">{t('colActions')}</span></Th>
                </tr>
              </thead>
              <tbody>
                {open.map((i) => <InviteRow key={i.id} invite={i} now={now} onOpen={onOpen} />)}
              </tbody>
            </Table>
          </div>
        )}
      </QueryState>
    </section>
  );
}

/** T1 and T2. `source` is the explicit parameter of the data (a test or the demo brings a fake, the app brings the HTTP source). */
export function TeamView({ source }: { source: TeamSource }) {
  const t = messages.useT();
  const actor = useActor();
  const manage = canManageTeam(actor);
  const members = useMembers(source);
  const invites = useInvites(source, manage);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [notice, setNotice] = useState('');
  const close = (): void => { setDialog(null); };
  const list = members.data ?? [];

  return (
    <div className="team-page">
      <header className="team-head">
        <h1 className="team-h1">{t('membersTitle')}</h1>
        {members.data !== undefined && <span className="team-count dz-text-muted">{t('membersCount', { count: list.length })}</span>}
        {manage && (
          <Button className="team-head-action" variant="primary" icon={<UserPlus size={16} aria-hidden="true" />} disabled={members.data === undefined} onClick={() => { setDialog({ kind: 'invite' }); }}>
            {t('inviteButton')}
          </Button>
        )}
      </header>
      <p role="status" className="team-notice">{notice}</p>
      <div className="team-grid">
        <div className="team-main">
          <QueryState query={members}><MembersTable members={list} onOpen={setDialog} /></QueryState>
          {manage && <InvitesSection source={source} onOpen={setDialog} />}
        </div>
        <aside className="team-roles" aria-labelledby="team-roles-title">
          <h2 id="team-roles-title" className="team-kicker">{t('rolesCard')}</h2>
          {ROLE_CARD.map(([name, desc]) => (
            <div key={name} className="team-role">
              <span>{t(name)}</span>
              <span className="team-sub dz-text-muted">{t(desc)}</span>
            </div>
          ))}
          <p className="team-sub dz-text-muted">{t('rolesScopeNote')}</p>
          {!manage && <p className="team-sub">{t('viewerNote')}</p>}
        </aside>
      </div>
      {dialog?.kind === 'invite' && <InviteDialog source={source} members={list} invites={invites.data ?? []} onClose={close} onDone={setNotice} />}
      {dialog?.kind === 'role' && <RoleDialog source={source} member={dialog.member} onClose={close} />}
      {dialog?.kind === 'scope' && <ScopeDialog source={source} member={dialog.member} onClose={close} />}
      {dialog?.kind === 'remove' && <RemoveDialog source={source} member={dialog.member} onClose={close} />}
      {dialog?.kind === 'resend' && <ResendDialog source={source} invite={dialog.invite} onClose={close} onDone={setNotice} />}
      {dialog?.kind === 'revoke' && <RevokeInviteDialog source={source} invite={dialog.invite} onClose={close} onDone={setNotice} />}
    </div>
  );
}

export default function TeamPage() {
  const api = useApi();
  const { company } = useSession();
  const orgId = company?.id ?? '';
  const source = useMemo(() => createDefaultSource(api, orgId), [api, orgId]);
  return <TeamView source={source} />;
}
