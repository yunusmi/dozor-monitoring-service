import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { Select } from '@dozor/ui/select';
import { useState } from 'react';
import { useActor, useNow, useTeamAction } from './data';
import { messages, type TeamT } from './messages';
import { ConfirmDialog, FormDialog, ScopePicker, roleLabel, useDefaultScope } from './parts';
import { EMAIL_MAX, emailProblem, mayGrantAllEnvironments, type EmailProblem } from './rules';
import { ASSIGNABLE_ROLES, type AssignableRole, type EnvScope, type TeamInvite, type TeamMember, type TeamSource } from './source';

const EMAIL_ERROR = {
  empty: 'emailEmpty',
  invalid: 'emailInvalid',
  duplicateMember: 'emailDuplicateMember',
  duplicateInvite: 'emailDuplicateInvite',
} as const satisfies Record<EmailProblem, Parameters<TeamT>[0]>;

export interface InviteDialogProps {
  source: TeamSource;
  members: readonly TeamMember[];
  invites: readonly TeamInvite[];
  onClose: () => void;
  onDone: (message: string) => void;
}

/** T2: invite by email with a role and an environment scope. Validated here (shape, duplicates); the server validates again. */
export function InviteDialog({ source, members, invites, onClose, onDone }: InviteDialogProps) {
  const t = messages.useT();
  const actor = useActor();
  const now = useNow();
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<AssignableRole>('engineer');
  const initial = useDefaultScope(mayGrantAllEnvironments(actor));
  const [scope, setScope] = useState<EnvScope>(initial);
  const [touched, setTouched] = useState(false);
  const action = useTeamAction((input: { email: string; role: AssignableRole; envScope: EnvScope }, key) => source.createInvite(input, key), ['invites']);

  const problem = emailProblem(email, members, invites, now);
  const scopeEmpty = scope !== null && scope.length === 0;
  const submit = (): void => {
    setTouched(true);
    if (problem !== null || scopeEmpty) return;
    const address = email.trim();
    action.run({ email: address, role, envScope: scope }).then(() => { onDone(t('inviteSent', { email: address })); onClose(); }, () => undefined);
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
      <ScopePicker value={scope} onChange={setScope} allowAll={mayGrantAllEnvironments(actor)} error={touched && scopeEmpty ? t('scopeError') : undefined} />
    </FormDialog>
  );
}

export function ResendDialog({ source, invite, onClose, onDone }: { source: TeamSource; invite: TeamInvite; onClose: () => void; onDone: (message: string) => void }) {
  const t = messages.useT();
  const action = useTeamAction((_: null, key) => source.resendInvite(invite.id, key), ['invites']);
  return (
    <ConfirmDialog
      destructive={false}
      title={t('resendTitle')}
      confirmLabel={t('resendConfirm')}
      busy={action.pending}
      error={action.error}
      onClose={onClose}
      onConfirm={() => { action.run(null).then(() => { onDone(t('resendDone', { email: invite.email })); onClose(); }, () => undefined); }}
    >
      <p>{t('resendText', { email: invite.email })}</p>
    </ConfirmDialog>
  );
}

export function RevokeInviteDialog({ source, invite, onClose, onDone }: { source: TeamSource; invite: TeamInvite; onClose: () => void; onDone: (message: string) => void }) {
  const t = messages.useT();
  const action = useTeamAction((_: null) => source.revokeInvite(invite.id), ['invites']);
  return (
    <ConfirmDialog
      title={t('revokeInviteTitle')}
      confirmLabel={t('revokeInviteConfirm')}
      busy={action.pending}
      error={action.error}
      onClose={onClose}
      onConfirm={() => { action.run(null).then(() => { onDone(t('revokeInviteDone', { email: invite.email })); onClose(); }, () => undefined); }}
    >
      <p>{t('revokeInviteText', { email: invite.email })}</p>
    </ConfirmDialog>
  );
}
