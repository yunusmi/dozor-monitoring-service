import { Banner } from '@dozor/ui/banner';
import { Button, ButtonLink } from '@dozor/ui/button';
import { Dialog } from '@dozor/ui/dialog';
import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { Toggle } from '@dozor/ui/toggle';
import { WarningCircle } from '@phosphor-icons/react/dist/ssr/WarningCircle';
import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useRef, useState, type FormEvent } from 'react';
import { isAbort, isApiError, queryKey, useActionKey, useSession, useSessionActions, type QueryScope } from '../../app/public';
import { messages, type CompanyT } from './messages';
import { canEditCompany, canExport, canLeave, canViewCompany, isValidZone, leaveVerdict, mustCountOwners, nameProblem, NAME_MAX, type Actor } from './rules';
import { exportHref, type CompanyInfo, type CompanySource, type CompanyUsage } from './source';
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

type Problem = 'forbidden' | 'unknown' | 'other';
function problemOf(error: unknown): Problem {
  if (isApiError(error)) {
    if (error.status === 403 || error.code === 'forbidden') return 'forbidden';
    if (error.mayHaveBeenApplied || error.status >= 500 || error.status === 408 || error.code === 'invalid_response') return 'unknown';
    return 'other';
  }
  return 'unknown';
}

function CompanyForm({ source, info, editable, saved, setSaved }: { source: CompanySource; info: CompanyInfo; editable: boolean; saved: boolean; setSaved: (v: boolean) => void }) {
  const t = messages.useT();
  const client = useQueryClient();
  const scope = useScope();
  const [name, setName] = useState(info.name);
  const [zone, setZone] = useState(info.timezone);
  const [ai, setAi] = useState(info.ai_enabled);
  const [submitted, setSubmitted] = useState(false);
  const mutation = useMutation({
    mutationFn: () => source.update({ name: name.trim(), timezone: zone.trim(), aiEnabled: ai }),
    onSuccess: () => { setSaved(true); },
    onSettled: async () => { await client.invalidateQueries({ queryKey: queryKey(scope, 'company') }); },
  });
  const nameIssue = nameProblem(name);
  const zoneIssue = isValidZone(zone) ? null : 'zone';
  const nameError = nameIssue === 'empty' ? t('nameEmpty') : nameIssue === 'tooLong' ? t('nameTooLong', { count: NAME_MAX }) : null;
  const dirty = name.trim() !== info.name || zone.trim() !== info.timezone || ai !== info.ai_enabled;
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
          {(c) => <Input {...c} value={`dozor.dev/${info.slug}`} readOnly />}
        </Field>
        <Field label={t('fieldTimezone')} hint={t('timezoneHint')} error={submitted && zoneIssue !== null ? t('zoneInvalid') : null}>
          {(c) => <Input {...c} value={zone} readOnly={!editable} onChange={(e) => { setZone(e.target.value); setSaved(false); }} invalid={submitted && zoneIssue !== null} />}
        </Field>
        <Field label={t('fieldRegion')} hint={t('regionFixed')}>
          {(c) => <Input {...c} value={region} readOnly />}
        </Field>
      </div>
      <Toggle checked={ai} onChange={(next) => { setAi(next); setSaved(false); }} label={t('aiLabel')} disabled={!editable} />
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
          {problem === 'unknown' ? t('maybeSavedText') : problem === 'forbidden' ? t('forbiddenText') : t('saveFailedText')}
        </Banner>
      )}
    </form>
  );
}

function CompanyCard({ source, editable }: { source: CompanySource; editable: boolean }) {
  const scope = useScope();
  const info = useQuery({ queryKey: queryKey(scope, 'company'), queryFn: ({ signal }) => source.get(signal), retry: retryOnce });
  // the form is keyed by the saved values: a refresh after an unknown outcome shows what the server holds
  const key = info.data === undefined ? 'none' : `${info.data.name}|${info.data.timezone}|${String(info.data.ai_enabled)}`;
  const [saved, setSaved] = useState(false);
  return <QueryState query={info}>{info.data !== undefined && <CompanyForm key={key} source={source} info={info.data} editable={editable} saved={saved} setSaved={setSaved} />}</QueryState>;
}

// ---- leaving ----------------------------------------------------------------------------------------------------------------

function leaveErrorText(t: CompanyT, error: unknown): string {
  if (isApiError(error)) {
    if (error.rawCode === 'last_owner' || error.status === 409) return t('leaveRefusedLast');
    if (error.status === 403 || error.code === 'forbidden') return t('leaveForbidden');
    if (error.mayHaveBeenApplied || error.status >= 500 || error.status === 408 || error.code === 'invalid_response') return t('leaveMaybeDone');
    return t('leaveFailed');
  }
  return t('leaveMaybeDone');
}

function LeaveDialog({ source, companyName, onClose }: { source: CompanySource; companyName: string; onClose: () => void }) {
  const t = messages.useT();
  const client = useQueryClient();
  const navigate = useNavigate();
  const sessionActions = useSessionActions();
  const { company } = useSession();
  const orgId = company?.id ?? '';
  const action = useActionKey();
  const cancel = useRef<HTMLButtonElement>(null);
  const mutation = useMutation({
    mutationFn: async () => {
      try {
        await source.leave(action.key());
        action.settle();
      } catch (error) {
        action.settle(error);
        throw error;
      }
    },
    onSuccess: async () => {
      await sessionActions.signedIn();
      client.removeQueries({ queryKey: ['dozor', orgId] });
      await navigate({ to: '/' });
    },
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
    </Dialog>
  );
}

function LeaveRow({ source, actor }: { source: CompanySource; actor: Actor }) {
  const t = messages.useT();
  const { company } = useSession();
  const scope = useScope();
  const count = mustCountOwners(actor);
  const members = useQuery({ queryKey: queryKey(scope, 'company-members'), queryFn: ({ signal }) => source.listMembers(signal), enabled: count, retry: retryOnce });
  const [open, setOpen] = useState(false);
  const verdict = leaveVerdict(actor, count ? (members.data ?? null) : []);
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

function DangerZone({ source, actor }: { source: CompanySource; actor: Actor }) {
  const t = messages.useT();
  const { company } = useSession();
  return (
    <section className="company-section" aria-labelledby="company-danger-title">
      <h2 id="company-danger-title" className="company-kicker">{t('dangerKicker')}</h2>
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
      {view && <section className="company-section"><CompanyCard source={source} editable={canEditCompany(actor)} /></section>}
      <DangerZone source={source} actor={actor} />
    </div>
  );
}

export default function CompanyPage() {
  const source = useCompanySource();
  return source === null ? null : <CompanyView source={source} />;
}
