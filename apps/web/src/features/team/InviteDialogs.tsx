import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { Select } from '@dozor/ui/select';
import { useState } from 'react';
import { useNow, useTeamAction } from './data';
import { messages, type TeamT } from './messages';
import { ConfirmDialog, FormDialog, ScopePicker, roleLabel } from './parts';
import { EMAIL_MAX, MAX_TEAMS, TEAM_MAX, TEAMS_TEXT_MAX, emailProblem, parseTeams, teamsProblem, type EmailProblem, type TeamsProblem } from './rules';
import { ASSIGNABLE_ROLES, type AssignableRole, type EnvScope, type InviteInput, type TeamInvite, type TeamMember, type TeamSource } from './source';

const EMAIL_ERROR = {
  empty: 'emailEmpty',
  invalid: 'emailInvalid',
  duplicateMember: 'emailDuplicateMember',
  duplicateInvite: 'emailDuplicateInvite',
} as const satisfies Record<EmailProblem, Parameters<TeamT>[0]>;

const TEAMS_ERROR = {
  tooMany: 'teamsTooMany',
  tooLong: 'teamsTooLong',
  invalid: 'teamsInvalid',
} as const satisfies Record<TeamsProblem, Parameters<TeamT>[0]>;

export interface InviteDialogProps {
  source: TeamSource;
  members: readonly TeamMember[];
  invites: readonly TeamInvite[];
  onClose: () => void;
  onDone: (message: string) => void;
}

/**
 * Invite by email with a role, an environment scope and teams (T-249, optional, comma-separated free labels). Validated here (shape,
 * duplicates, bounds of the teams); the server validates again.
 */
export function InviteDialog({ source, members, invites, onClose, onDone }: InviteDialogProps) {
  const t = messages.useT();
  const now = useNow();
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<AssignableRole>('engineer');
  const [scope, setScope] = useState<EnvScope>(null);
  const [teamsText, setTeamsText] = useState('');
  const [touched, setTouched] = useState(false);
  const action = useTeamAction((input: InviteInput, key) => source.createInvite(input, key), ['invites']);

  const problem = emailProblem(email, members, invites, now);
  const scopeEmpty = scope !== null && scope.length === 0;
  const teams = parseTeams(teamsText);
  const teamsError = teamsProblem(teams);
  const submit = (): void => {
    setTouched(true);
    if (problem !== null || scopeEmpty || teamsError !== null) return;
    const address = email.trim();
    action.run({ email: address, role, envScope: scope, teams }).then(() => { onDone(t('inviteSent', { email: address })); onClose(); }, () => undefined);
  };
  return (
    <FormDialog title={t('inviteDialogTitle')} submitLabel={t('inviteSend')} onSubmit={submit} onClose={onClose} busy={action.pending} error={action.error}>
      <Field label={t('fieldEmail')} hint={t('emailHint')} required error={touched && problem !== null ? t(EMAIL_ERROR[problem]) : undefined}>
        {(control) => (
          <Input {...control} type="email" autoComplete="off" maxLength={EMAIL_MAX} value={email} onChange={(e) => { setEmail(e.target.value); }} onBlur={() => { if (email !== '') setTouched(true); }} />
        )}
      </Field>
      <Field label={t('fieldRole')}>
        {(control) => (
          <Select {...control} value={role} onChange={(e) => { setRole(e.target.value as AssignableRole); }}>
            {ASSIGNABLE_ROLES.map((r) => <option key={r} value={r}>{roleLabel(t, r)}</option>)}
          </Select>
        )}
      </Field>
      <ScopePicker value={scope} onChange={setScope} error={touched && scopeEmpty ? t('scopeError') : undefined} />
      <Field
        label={t('fieldTeams')}
        hint={t('teamsHint')}
        error={teamsError === null ? undefined : t(TEAMS_ERROR[teamsError], { max: teamsError === 'tooMany' ? MAX_TEAMS : TEAM_MAX })}
      >
        {(control) => (
          <Input {...control} type="text" autoComplete="off" maxLength={TEAMS_TEXT_MAX} value={teamsText} onChange={(e) => { setTeamsText(e.target.value); }} />
        )}
      </Field>
    </FormDialog>
  );
}

export function ResendDialog({ source, invite, onClose, onDone }: { source: TeamSource; invite: TeamInvite; onClose: () => void; onDone: (message: string) => void }) {
  const t = messages.useT();
  const action = useTeamAction((_: void, key) => source.resendInvite(invite.id, key), ['invites']);
  return (
    <ConfirmDialog
      destructive={false}
      title={t('resendTitle')}
      confirmLabel={t('resendConfirm')}
      busy={action.pending}
      error={action.error}
      onClose={onClose}
      onConfirm={() => { action.run().then(() => { onDone(t('resendDone', { email: invite.email })); onClose(); }, () => undefined); }}
    >
      <p>{t('resendText', { email: invite.email })}</p>
    </ConfirmDialog>
  );
}

export function RevokeInviteDialog({ source, invite, onClose, onDone }: { source: TeamSource; invite: TeamInvite; onClose: () => void; onDone: (message: string) => void }) {
  const t = messages.useT();
  const action = useTeamAction(() => source.revokeInvite(invite.id), ['invites']);
  return (
    <ConfirmDialog
      title={t('revokeInviteTitle')}
      confirmLabel={t('revokeInviteConfirm')}
      busy={action.pending}
      error={action.error}
      onClose={onClose}
      onConfirm={() => { action.run().then(() => { onDone(t('revokeInviteDone', { email: invite.email })); onClose(); }, () => undefined); }}
    >
      <p>{t('revokeInviteText', { email: invite.email })}</p>
    </ConfirmDialog>
  );
}
