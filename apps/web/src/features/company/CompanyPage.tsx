import { Banner } from '@dozor/ui/banner';
import { Button, ButtonLink } from '@dozor/ui/button';
import { Dialog } from '@dozor/ui/dialog';
import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { Select } from '@dozor/ui/select';
import { Toggle } from '@dozor/ui/toggle';
import { WarningCircle } from '@phosphor-icons/react/dist/ssr/WarningCircle';
import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { storageRegions, isAbort, isApiError, queryKey, useActionKey, useSession, useSessionActions, useSessionState, type QueryScope } from '../../app/public';
import { messages, type CompanyT } from './messages';
import {
  canEditCompany, canExport, canLeave, canRequireMfa, canTransferOwnership, canViewCompany, isValidZone, leaveVerdict, memberLabel, mustCountOwners, nameProblem,
  NAME_MAX, proofProblem, TRANSFER_FACTORS, transferCandidates, type Actor,
} from './rules';
import { exportHref, FACTOR_FIELD, type CompanyInfo, type CompanyMember, type CompanySource, type CompanyUsage, type TransferFactor, type TransferProof } from './source';
import { useCompanySource } from './useCompanySource';
import './company.css';

/** An answered error is shown with a retry button; only a lost connection is tried once more by itself. */
const retryOnce = (count: number, error: Error): boolean => !isAbort(error) && !isApiError(error) && count < 1;

function useActor(): Actor {
  const { company } = useSession();
  return { role: company?.role ?? '', unrestrictedScope: company?.unrestrictedScope === true };
}

function useScope(): QueryScope {
  const { company } = useSession();
  return { orgId: company?.id ?? '', envId: null };
}

/** Loading and error of a block, with a retry. The loaded state is the caller's. */
function QueryState({ query, children }: { query: UseQueryResult<unknown>; children: React.ReactNode }) {
  const t = messages.useT();
  if (query.isPending) return <p role="status" aria-busy="true" className="company-status dz-text-muted">{t('loading')}</p>;
  if (query.isError) {
    return (
      <Banner
        tone="problem"
        announce="assertive"
        icon={<WarningCircle size={18} />}
        title={t('loadErrorTitle')}
        action={<Button variant="secondary" loading={query.isFetching} onClick={() => { void query.refetch(); }}>{t('retry')}</Button>}
      >
        {t('loadErrorText')}
      </Banner>
    );
  }
  return <>{children}</>;
}

// ---- plan and usage ---------------------------------------------------------------------------------------------------------

function UsageCard({ name, value, sub }: { name: string; value: string; sub: string }) {
  return (
    <div className="company-card">
      <span className="company-card-name dz-text-muted">{name}</span>
      <span className="company-card-value">{value}</span>
      <span className="company-card-sub dz-text-muted">{sub}</span>
    </div>
  );
}

function UsageCards({ usage }: { usage: CompanyUsage }) {
  const t = messages.useT();
  return (
    <div className="company-usage">
      <UsageCard name={t('usageMembers')} value={String(usage.members)} sub={usage.pendingInvites === 0 ? t('usageNoInvites') : t('usageMembersSub', { count: usage.pendingInvites })} />
      <UsageCard name={t('usageChecks')} value={`${usage.services} · ${usage.checks}`} sub={t('usageChecksSub', { count: usage.environments })} />
      <UsageCard name={t('usageStatusPages')} value={String(usage.statusPages)} sub={t('usageStatusPagesSub')} />
    </div>
  );
}

function PlanAndUsage({ source }: { source: CompanySource }) {
  const t = messages.useT();
  const scope = useScope();
  const usage = useQuery({ queryKey: queryKey(scope, 'company-usage'), queryFn: ({ signal }) => source.usage(signal), retry: retryOnce });
  return (
    <section className="company-section" aria-labelledby="company-plan-title">
      <h2 id="company-plan-title" className="company-kicker">{t('planKicker')}</h2>
      <p className="company-plan"><span className="company-plan-name">{t('planFree')}</span> <span className="dz-text-muted">{t('planText')}</span></p>
      <h2 className="company-kicker">{t('usageKicker')}</h2>
      <QueryState query={usage}>{usage.data !== undefined && <UsageCards usage={usage.data} />}</QueryState>
    </section>
  );
}

// ---- the company form -------------------------------------------------------------------------------------------------------

type Problem = 'forbidden' | 'ownMfa' | 'unknown' | 'other';
function problemOf(error: unknown): Problem {
  if (isApiError(error)) {
    // T-382: switching the requirement on needs the owner's own second factor first (a rule of the server).
    if (error.code === 'invalid_state' && error.field === 'body.mfa_required') return 'ownMfa';
    if (error.status === 403 || error.code === 'forbidden') return 'forbidden';
    if (error.mayHaveBeenApplied || error.status >= 500 || error.status === 408 || error.code === 'invalid_response') return 'unknown';
    return 'other';
  }
  return 'unknown';
}

function CompanyForm({ source, info, editable, mfaEditable, saved, setSaved }: { source: CompanySource; info: CompanyInfo; editable: boolean; mfaEditable: boolean; saved: boolean; setSaved: (v: boolean) => void }) {
  const t = messages.useT();
  const client = useQueryClient();
  const scope = useScope();
  const [name, setName] = useState(info.name);
  const [zone, setZone] = useState(info.timezone);
  const [ai, setAi] = useState(info.ai_enabled);
  const [mfa, setMfa] = useState(info.mfa_required);
  // Sent only when it changed: the server refuses the field to anyone but the owner, even with the stored value.
  const mfaChanged = mfa !== info.mfa_required;
  const [submitted, setSubmitted] = useState(false);
  const mutation = useMutation({
    mutationFn: () => source.update({ name: name.trim(), timezone: zone.trim(), aiEnabled: ai, ...(mfaChanged ? { mfaRequired: mfa } : {}) }),
    onSuccess: () => { setSaved(true); },
    onSettled: async () => { await client.invalidateQueries({ queryKey: queryKey(scope, 'company') }); },
  });
  const nameIssue = nameProblem(name);
  const zoneIssue = isValidZone(zone) ? null : 'zone';
  const nameError = nameIssue === 'empty' ? t('nameEmpty') : nameIssue === 'tooLong' ? t('nameTooLong', { count: NAME_MAX }) : null;
  const dirty = name.trim() !== info.name || zone.trim() !== info.timezone || ai !== info.ai_enabled || mfaChanged;
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    setSubmitted(true);
    setSaved(false);
    if (nameIssue !== null || zoneIssue !== null || !dirty) return;
    mutation.mutate();
  };
  const problem = mutation.isError ? problemOf(mutation.error) : null;
  const region = info.region === 'ru' ? t('regionRu') : info.region === 'eu' ? t('regionEu') : String(info.region);
  return (
    <form className="company-form" onSubmit={submit} noValidate aria-labelledby="company-form-title">
      <h2 id="company-form-title" className="company-kicker">{t('companyKicker')}</h2>
      <div className="company-fields">
        <Field label={t('fieldName')} error={submitted ? nameError : null} required>
          {(c) => <Input {...c} value={name} maxLength={NAME_MAX + 20} readOnly={!editable} onChange={(e) => { setName(e.target.value); setSaved(false); }} invalid={submitted && nameError !== null} />}
        </Field>
        <Field label={t('fieldAddress')}>
          {(c) => <Input {...c} value={`app.dozor.run/${info.slug}`} readOnly />}
        </Field>
        <Field label={t('fieldTimezone')} hint={t('timezoneHint')} error={submitted && zoneIssue !== null ? t('zoneInvalid') : null}>
          {(c) => <Input {...c} value={zone} readOnly={!editable} onChange={(e) => { setZone(e.target.value); setSaved(false); }} invalid={submitted && zoneIssue !== null} />}
        </Field>
        {storageRegions().length > 1 && <Field label={t('fieldRegion')} hint={t('regionFixed')}>
          {(c) => <Input {...c} value={region} readOnly />}
        </Field>}
      </div>
      <Toggle checked={ai} onChange={(next) => { setAi(next); setSaved(false); }} label={t('aiLabel')} disabled={!editable} />
      <div className="company-mfa">
        <Toggle checked={mfa} onChange={(next) => { setMfa(next); setSaved(false); }} label={t('mfaLabel')} disabled={!editable || !mfaEditable} aria-describedby="company-mfa-hint" />
        <span id="company-mfa-hint" className="company-row-sub dz-text-muted">{mfa && !info.mfa_required ? t('mfaTurningOn') : t('mfaHint')}{mfaEditable ? '' : ` ${t('mfaOwnerOnly')}`}</span>
      </div>
      {editable ? (
        <div className="company-actions">
          <Button type="submit" variant="primary" loading={mutation.isPending} disabled={!dirty}>{t('save')}</Button>
          <span role="status" className="company-saved dz-text-muted">{saved ? t('saved') : ''}</span>
        </div>
      ) : (
        <p className="company-note dz-text-muted">{t('readOnlyNote')}</p>
      )}
      {problem !== null && (
        <Banner
          tone="problem"
          announce="assertive"
          icon={<WarningCircle size={18} />}
          title={problem === 'unknown' ? t('maybeSavedTitle') : t('saveFailedTitle')}
        >
          {problem === 'unknown' ? t('maybeSavedText') : problem === 'forbidden' ? t('forbiddenText') : problem === 'ownMfa' ? t('mfaOwnFirst') : t('saveFailedText')}
        </Banner>
      )}
    </form>
  );
}

function CompanyCard({ source, editable, mfaEditable }: { source: CompanySource; editable: boolean; mfaEditable: boolean }) {
  const scope = useScope();
  const info = useQuery({ queryKey: queryKey(scope, 'company'), queryFn: ({ signal }) => source.get(signal), retry: retryOnce });
  // the form is keyed by the saved values: a refresh after an unknown outcome shows what the server holds
  const key = info.data === undefined ? 'none' : `${info.data.name}|${info.data.timezone}|${String(info.data.ai_enabled)}|${String(info.data.mfa_required)}`;
  const [saved, setSaved] = useState(false);
  return <QueryState query={info}>{info.data !== undefined && <CompanyForm key={key} source={source} info={info.data} editable={editable} mfaEditable={mfaEditable} saved={saved} setSaved={setSaved} />}</QueryState>;
}

// ---- leaving ----------------------------------------------------------------------------------------------------------------

const MAYBE_CODES: readonly string[] = ['idempotency_in_progress', 'idempotency_conflict', 'invalid_response'];

/** The outcome is not known: no answer, 5xx, 408, an unreadable 2xx, or an idempotency state that says the first try may still run. */
function leaveOutcomeUnknown(error: unknown): boolean {
  if (!isApiError(error)) return true;
  return error.mayHaveBeenApplied || error.status >= 500 || error.status === 408 || MAYBE_CODES.includes(error.code);
}

function leaveErrorText(t: CompanyT, error: unknown): string {
  if (isApiError(error)) {
    // only the code decides: a 409 of another kind (idempotency) is not "you are the last owner"
    if (error.rawCode === 'last_owner' || error.code === 'conflict') return t('leaveRefusedLast');
    if (error.status === 403 || error.code === 'forbidden') return t('leaveForbidden');
  }
  return leaveOutcomeUnknown(error) ? t('leaveMaybeDone') : t('leaveFailed');
}

function LeaveDialog({ source, companyName, onClose }: { source: CompanySource; companyName: string; onClose: () => void }) {
  const t = messages.useT();
  const client = useQueryClient();
  const navigate = useNavigate();
  const sessionActions = useSessionActions();
  const { company } = useSession();
  const orgId = company?.id ?? '';
  const state = useSessionState();
  const latest = useRef(state);
  useEffect(() => { latest.current = state; }, [state]);
  const action = useActionKey();
  const cancel = useRef<HTMLButtonElement>(null);
  const [stillListed, setStillListed] = useState(false);

  /** Loads the session again and says whether this company is gone from it. A failed reload says "no": we never walk into a company we may have left. */
  const reloadShowsLeft = async (): Promise<boolean> => {
    try {
      await sessionActions.signedIn();
      await new Promise<void>((resolve) => { setTimeout(resolve, 0); });
    } catch {
      return false;
    }
    const now = latest.current;
    return now.status !== 'authenticated' || !now.snapshot.companies.some((c) => c.id === orgId);
  };
  const finish = async (): Promise<void> => {
    if (await reloadShowsLeft()) {
      client.removeQueries({ queryKey: ['dozor', orgId] });
      await navigate({ to: '/' });
    } else {
      setStillListed(true);
    }
  };
  const mutation = useMutation({
    mutationFn: async () => {
      setStillListed(false);
      try {
        await source.leave(action.key());
        action.settle();
      } catch (error) {
        action.settle(error);
        throw error;
      }
    },
    onSuccess: finish,
    // an unknown outcome: the session tells whether we are still a member
    onError: async (error) => { if (leaveOutcomeUnknown(error)) await finish(); },
  });
  const busy = mutation.isPending;
  return (
    <Dialog
      open
      role="alertdialog"
      onClose={busy ? () => undefined : onClose}
      title={t('leaveDialogTitle', { name: companyName })}
      initialFocus={cancel}
      actions={
        <>
          <Button ref={cancel} variant="ghost" onClick={onClose} disabled={busy}>{t('cancel')}</Button>
          <Button variant="primary" loading={busy} onClick={() => { mutation.mutate(); }}>{t('leaveConfirm')}</Button>
        </>
      }
    >
      <p>{t('leaveDialogText')}</p>
      {mutation.isError && <Banner tone="problem" announce="assertive" icon={<WarningCircle size={18} />} title={leaveErrorText(t, mutation.error)} />}
      {stillListed && <Banner tone="problem" announce="assertive" icon={<WarningCircle size={18} />} title={t('leaveStillListed')} />}
    </Dialog>
  );
}

function LeaveRow({ source, actor }: { source: CompanySource; actor: Actor }) {
  const t = messages.useT();
  const { company, snapshot } = useSession();
  const scope = useScope();
  const count = mustCountOwners(actor);
  const members = useQuery({ queryKey: queryKey(scope, 'company-members'), queryFn: ({ signal }) => source.listMembers(signal), enabled: count, retry: retryOnce });
  const [open, setOpen] = useState(false);
  const verdict = leaveVerdict(actor, snapshot.user.id, count ? (members.data ?? null) : []);
  let why = '';
  if (!verdict.allowed) {
    if (verdict.reason === 'lastOwner') why = t('leaveLastOwner');
    else if (!canLeave(actor)) why = t('leaveUnavailable');
    else why = members.isError ? t('leaveCheckFailed') : t('leaveChecking');
  }
  const name = company?.name ?? '';
  return (
    <div className="company-row company-row-danger">
      <span className="company-row-text">
        <span className="company-row-title">{t('leaveTitle')}</span>
        <span id="company-leave-text" className="company-row-sub dz-text-muted">{t('leaveText', { name })}</span>
        {why !== '' && <span id="company-leave-why" role="status" className="company-row-sub">{why}</span>}
      </span>
      <Button variant="secondary" disabled={!verdict.allowed} aria-describedby={why === '' ? 'company-leave-text' : 'company-leave-why'} onClick={() => { setOpen(true); }}>{t('leaveButton')}</Button>
      {open && <LeaveDialog source={source} companyName={name} onClose={() => { setOpen(false); }} />}
    </div>
  );
}

// ---- transferring the ownership (T-383) -------------------------------------------------------------------------------------

const FACTOR_ERROR_FIELDS: readonly string[] = Object.values(FACTOR_FIELD).map((name) => `body.${name}`);

/** T-420: the server refused the factor itself (wrong, or malformed): shown at the field, the member list stays as it is. */
function factorErrorText(t: CompanyT, error: unknown): string | null {
  if (!isApiError(error)) return null;
  if (error.code === 'invalid_credentials') return t('transferWrongPassword');
  if (error.code === 'invalid_code') return t('transferWrongCode');
  if (error.code === 'validation_failed' && error.field !== undefined && FACTOR_ERROR_FIELDS.includes(error.field)) {
    return error.field === 'body.code' ? t('transferCodeFormat') : error.field === 'body.backup_code' ? t('transferBackupFormat') : t('transferFactorEmpty');
  }
  return null;
}

/** T-420: the server wants the other factor (2FA on: a code; off: the password). */
const isFactorMismatch = (error: unknown): boolean =>
  isApiError(error) && error.code === 'invalid_state' && error.field !== undefined && FACTOR_ERROR_FIELDS.includes(error.field);

/** The banner of a failed transfer; null when the problem is shown at the factor field. `sent`: the factor of the failed try. */
function transferErrorText(t: CompanyT, error: unknown, sent: TransferFactor | undefined): string | null {
  if (factorErrorText(t, error) !== null) return null;
  if (isApiError(error)) {
    if (error.code === 'account_locked') return t('transferLocked');
    if (isFactorMismatch(error)) return sent === 'password' ? t('transferNeedsCode') : t('transferNeedsPassword');
    // The company requires 2FA and the chosen admin has none (a 409, never the 403 that sends YOU to the setup).
    if (error.code === 'mfa_required' && error.field === 'body.user_id') return t('transferTargetNoMfa');
    // Only the codes of this route decide: another 409 (idempotency) or another 404 is not "this member cannot take it".
    if (error.code === 'invalid_state' && error.field === 'body.user_id') return t('transferTargetInvalid');
    if (error.code === 'not_found' && error.field === 'body.user_id') return t('transferTargetGone');
    if (error.status === 403 || error.code === 'forbidden') return t('transferForbidden');
    if (error.code === 'conflict') return t('transferConflict');
  }
  return leaveOutcomeUnknown(error) ? t('transferMaybeDone') : t('transferFailed');
}

function TransferDialog({ source, candidates, companyName, mfaRequired, onClose, onDone }: {
  source: CompanySource;
  candidates: readonly CompanyMember[];
  companyName: string;
  mfaRequired: boolean;
  onClose: () => void;
  onDone: (name: string) => void;
}) {
  const t = messages.useT();
  const client = useQueryClient();
  const scope = useScope();
  const sessionActions = useSessionActions();
  const action = useActionKey();
  const cancel = useRef<HTMLButtonElement>(null);
  const [chosen, setChosen] = useState('');
  // T-420: the factor follows GET /me (2FA on: a code, off: the password) unless the person switched it or the server asked for the
  // other one. Unknown (/me failed): the person picks. The value lives only in this state; it is never stored or logged.
  const own = useQuery({ queryKey: queryKey(scope, 'company-own-factor'), queryFn: ({ signal }) => source.ownSecondFactor(signal), retry: retryOnce });
  const [picked, setPicked] = useState<TransferFactor | null>(null);
  const [secret, setSecret] = useState('');
  const [tried, setTried] = useState(false);
  const factor: TransferFactor | null = picked ?? (own.data === undefined ? (own.isError ? 'password' : null) : own.data ? 'code' : 'password');
  const pick = (next: TransferFactor): void => { setPicked(next); setSecret(''); setTried(false); };
  // The roles changed (or may have): the member list and the session (this person's role) are read again.
  const refresh = async (): Promise<void> => {
    await client.invalidateQueries({ queryKey: queryKey(scope, 'company-members') });
    try {
      await sessionActions.signedIn();
    } catch {
      // The next session probe brings the new role; the server decides on every request anyway.
    }
  };
  const mutation = useMutation({
    mutationFn: async ({ userId, proof }: { userId: string; proof: TransferProof }) => {
      try {
        const result = await source.transferOwnership(userId, proof, action.key());
        action.settle();
        return result;
      } catch (error) {
        action.settle(error);
        throw error;
      }
    },
    onSuccess: async (result) => {
      onDone(memberLabel(result.owner));
      await refresh();
    },
    // A refusal about the factor: the field says why (a wrong one is typed again; the other factor is offered at once).
    // A refusal about the member, or an unknown outcome: the list shows what holds now.
    onError: async (error, sent) => {
      // Emptied for the next try; the local "empty" check waits for the next press, so the server's reason stays visible.
      if (factorErrorText(t, error) !== null) { setSecret(''); setTried(false); return; }
      if (isFactorMismatch(error)) { pick(sent.proof.factor === 'password' ? 'code' : 'password'); return; }
      if (isApiError(error) && error.code === 'account_locked') return;
      if (isApiError(error) && (error.code === 'invalid_state' || error.code === 'not_found' || error.code === 'mfa_required' || error.status === 403)) await refresh();
      else if (leaveOutcomeUnknown(error)) await refresh();
    },
  });
  const busy = mutation.isPending;
  // A chosen member who dropped out of the list (refreshed after a refusal) is no choice any more.
  const choice = candidates.some((m) => m.user_id === chosen) ? chosen : '';
  const problem = factor === null ? null : proofProblem(factor, secret);
  const localError = tried && problem !== null ? t(problem === 'codeFormat' ? 'transferCodeFormat' : problem === 'backupFormat' ? 'transferBackupFormat' : 'transferFactorEmpty') : null;
  const fieldError = localError ?? (mutation.isError ? factorErrorText(t, mutation.error) : null);
  const banner = mutation.isError ? transferErrorText(t, mutation.error, mutation.variables?.proof.factor) : null;
  const submit = (): void => {
    setTried(true);
    if (choice === '' || factor === null || problem !== null) return;
    mutation.mutate({ userId: choice, proof: { factor, value: factor === 'password' ? secret : secret.trim() } });
  };
  return (
    <Dialog
      open
      role="alertdialog"
      onClose={busy ? () => undefined : onClose}
      title={t('transferDialogTitle', { name: companyName })}
      initialFocus={cancel}
      actions={
        <>
          <Button ref={cancel} variant="ghost" onClick={onClose} disabled={busy}>{t('cancel')}</Button>
          <Button variant="primary" loading={busy} disabled={choice === '' || factor === null} onClick={submit}>{t('transferConfirm')}</Button>
        </>
      }
    >
      <p>{t('transferDialogText')}</p>
      {mfaRequired && <p className="company-row-sub dz-text-muted">{t('transferMfaNote')}</p>}
      <Field label={t('transferTarget')} required>
        {(c) => (
          <Select {...c} value={choice} disabled={busy} onChange={(e) => { setChosen(e.target.value); }}>
            <option value="">{t('transferPick')}</option>
            {candidates.map((m) => <option key={m.user_id} value={m.user_id}>{memberLabel(m)}</option>)}
          </Select>
        )}
      </Field>
      <p className="company-row-sub dz-text-muted">{t('transferFactorHint')}</p>
      {factor === null ? (
        <p role="status" aria-busy="true" className="company-row-sub dz-text-muted">{t('transferFactorChecking')}</p>
      ) : (
        <>
          {own.isError && (
            <Field label={t('transferFactorKind')}>
              {(c) => (
                <Select {...c} value={factor} disabled={busy} onChange={(e) => { const next = TRANSFER_FACTORS.find((f) => f === e.target.value); if (next !== undefined) pick(next); }}>
                  <option value="password">{t('transferFactorPassword')}</option>
                  <option value="code">{t('transferFactorCode')}</option>
                  <option value="backup_code">{t('transferFactorBackup')}</option>
                </Select>
              )}
            </Field>
          )}
          <Field label={factor === 'password' ? t('transferFactorPassword') : factor === 'code' ? t('transferFactorCode') : t('transferFactorBackup')} error={fieldError} required>
            {(c) => (
              <Input
                {...c}
                key={factor}
                type={factor === 'password' ? 'password' : 'text'}
                autoComplete={factor === 'password' ? 'current-password' : factor === 'code' ? 'one-time-code' : 'off'}
                inputMode={factor === 'code' ? 'numeric' : undefined}
                maxLength={factor === 'code' ? 6 : factor === 'backup_code' ? 32 : 256}
                value={secret}
                disabled={busy}
                invalid={fieldError !== null}
                onChange={(e) => { setSecret(e.target.value); if (mutation.isError) mutation.reset(); }}
              />
            )}
          </Field>
          {!own.isError && factor !== 'password' && (
            <Button variant="ghost" disabled={busy} onClick={() => { pick(factor === 'code' ? 'backup_code' : 'code'); }}>
              {factor === 'code' ? t('transferUseBackup') : t('transferUseCode')}
            </Button>
          )}
        </>
      )}
      {banner !== null && <Banner tone="problem" announce="assertive" icon={<WarningCircle size={18} />} title={banner} />}
    </Dialog>
  );
}

function TransferRow({ source, onDone }: { source: CompanySource; onDone: (name: string) => void }) {
  const t = messages.useT();
  const { company, snapshot } = useSession();
  const scope = useScope();
  const members = useQuery({ queryKey: queryKey(scope, 'company-members'), queryFn: ({ signal }) => source.listMembers(signal), retry: retryOnce });
  const info = useQuery({ queryKey: queryKey(scope, 'company'), queryFn: ({ signal }) => source.get(signal), retry: retryOnce });
  const [open, setOpen] = useState(false);
  const candidates = transferCandidates(snapshot.user.id, members.data ?? null);
  let why = '';
  if (members.isPending) why = t('transferChecking');
  else if (members.isError) why = t('transferCheckFailed');
  else if (candidates.length === 0) why = t('transferNoAdmins');
  const name = company?.name ?? '';
  return (
    <div className="company-row company-row-danger">
      <span className="company-row-text">
        <span className="company-row-title">{t('transferTitle')}</span>
        <span id="company-transfer-text" className="company-row-sub dz-text-muted">{t('transferText')}</span>
        {why !== '' && <span id="company-transfer-why" role="status" className="company-row-sub">{why}</span>}
      </span>
      <Button variant="secondary" disabled={why !== ''} aria-describedby={why === '' ? 'company-transfer-text' : 'company-transfer-why'} onClick={() => { setOpen(true); }}>{t('transferButton')}</Button>
      {open && (
        <TransferDialog
          source={source}
          candidates={candidates}
          companyName={name}
          mfaRequired={info.data?.mfa_required === true}
          onClose={() => { setOpen(false); }}
          onDone={(owner) => { setOpen(false); onDone(owner); }}
        />
      )}
    </div>
  );
}

function DangerZone({ source, actor }: { source: CompanySource; actor: Actor }) {
  const t = messages.useT();
  const { company } = useSession();
  // Kept here, not in the row: after the transfer this person is an admin and the row is gone.
  const [transferredTo, setTransferredTo] = useState<string | null>(null);
  return (
    <section className="company-section" aria-labelledby="company-danger-title">
      <h2 id="company-danger-title" className="company-kicker">{t('dangerKicker')}</h2>
      <p role="status" className="company-saved dz-text-muted">{transferredTo === null ? '' : t('transferDone', { name: transferredTo })}</p>
      {canTransferOwnership(actor) && <TransferRow source={source} onDone={setTransferredTo} />}
      {canExport(actor) && company !== null && (
        <div className="company-row">
          <span className="company-row-text">
            <span className="company-row-title">{t('exportTitle')}</span>
            <span className="company-row-sub dz-text-muted">{t('exportText')}</span>
          </span>
          <ButtonLink variant="ghost" href={exportHref(company.id)} download>{t('exportButton')}</ButtonLink>
        </div>
      )}
      {canLeave(actor) && <LeaveRow source={source} actor={actor} />}
    </section>
  );
}

/** X2 company and plan. `source` is the explicit parameter of the data (a test or the demo brings a fake, the app the HTTP source). */
export function CompanyView({ source }: { source: CompanySource }) {
  const t = messages.useT();
  const actor = useActor();
  const view = canViewCompany(actor);
  return (
    <div className="company-page">
      <header className="company-head"><h1 className="company-h1">{t('title')}</h1></header>
      {view && <PlanAndUsage source={source} />}
      {view && <section className="company-section"><CompanyCard source={source} editable={canEditCompany(actor)} mfaEditable={canRequireMfa(actor)} /></section>}
      <DangerZone source={source} actor={actor} />
    </div>
  );
}

export default function CompanyPage() {
  const source = useCompanySource();
  return source === null ? null : <CompanyView source={source} />;
}
