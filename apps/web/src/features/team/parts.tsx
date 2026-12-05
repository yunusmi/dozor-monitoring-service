import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Checkbox } from '@dozor/ui/checkbox';
import { Dialog } from '@dozor/ui/dialog';
import { Tag } from '@dozor/ui/tag';
import { WarningCircle } from '@phosphor-icons/react/dist/ssr/WarningCircle';
import type { UseQueryResult } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useId, type FormEvent, type ReactNode } from 'react';
import { isApiError, useSession } from '../../app/public';
import { isKnownRole, type Denial } from './rules';
import { messages, type TeamT } from './messages';
import { retryAfterOf } from './retryAfter';
import type { EnvScope } from './source';

const ROLE_KEY = { owner: 'roleOwner', admin: 'roleAdmin', engineer: 'roleEngineer', viewer: 'roleViewer' } as const;

export function roleLabel(t: TeamT, role: string): string {
  return isKnownRole(role) ? t(ROLE_KEY[role]) : t('roleUnknown');
}

/** Owner and admin are the two roles with power over the company: the accent marks them like in the mockup, the others stay grey. */
export function RoleTag({ role }: { role: string }) {
  const t = messages.useT();
  const variant = role === 'owner' || role === 'admin' ? 'accent' : isKnownRole(role) ? 'neutral' : 'outline';
  return <Tag variant={variant}>{roleLabel(t, role)}</Tag>;
}

export function denialText(t: TeamT, reason: Denial): string {
  switch (reason) {
    case 'self': return t('denySelf');
    case 'ownerOnly': return t('denyOwnerOnly');
    case 'lastOwner': return t('denyLastOwner');
    case 'ownerRole': return t('denyOwnerRole');
    case 'ownerScope': return t('denyOwnerScope');
    case 'role':
    case 'unknownRole': return t('denyRole');
  }
}

/** Environment names of a scope: "Все окружения", or the names it lists (an id this member may not see counts as "and N more"). */
export function useScopeText(): (scope: EnvScope) => string {
  const t = messages.useT();
  const { company } = useSession();
  const names = new Map((company?.environments ?? []).map((e) => [e.id, e.name]));
  return (scope) => {
    if (scope === null) return t('scopeAll');
    if (scope.length === 0) return t('scopeNone');
    const known = scope.flatMap((id) => { const n = names.get(id); return n === undefined ? [] : [n]; });
    const hidden = scope.length - known.length;
    return hidden === 0 ? known.join(', ') : known.length === 0 ? t('scopeMore', { count: hidden }) : `${known.join(', ')} ${t('scopeMore', { count: hidden })}`;
  };
}

// ---- the list states --------------------------------------------------------------------------------------------------------

/** Loading and error of a list, with a retry. The loaded state is the caller's. */
export function QueryState({ query, children }: { query: UseQueryResult<unknown>; children: ReactNode }) {
  const t = messages.useT();
  if (query.isPending) return <p role="status" aria-busy="true" className="team-status dz-text-muted">{t('loading')}</p>;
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

const WAIT_KEY = { seconds: 'waitSeconds', minutes: 'waitMinutes', hours: 'waitHours' } as const;

export function actionErrorText(t: TeamT, error: unknown): string {
  if (isApiError(error, 'rate_limited')) {
    const wait = retryAfterOf(error);
    return wait === null ? t('rateLimitedLater') : t('rateLimitedIn', { wait: t(WAIT_KEY[wait.unit], { count: wait.count }) });
  }
  return isApiError(error, 'forbidden') ? t('actionForbidden') : t('actionFailed');
}

/**
 * The outcome is unknown, "not done" would be a guess: the client's own flag (a lost or unreadable answer, a network or timeout error of an
 * unsafe request), a 5xx, a 408, a request still running on the server. An unreadable 4xx is a definite refusal.
 */
export function mayHaveBeenApplied(error: unknown): boolean {
  if (isApiError(error)) return error.mayHaveBeenApplied || error.status >= 500 || error.status === 408 || error.code === 'idempotency_in_progress';
  // NetworkError and TimeoutError are not exported by the app barrel: recognised by name, the flag is the client's own
  const transport = error instanceof Error && (error.name === 'NetworkError' || error.name === 'TimeoutError');
  return transport && 'mayHaveBeenApplied' in error && error.mayHaveBeenApplied === true;
}

/** `maybe`: what to say when the outcome is unknown (the default asks to check the list). */
export function ActionError({ error, maybe }: { error: unknown; maybe?: string | undefined }) {
  const t = messages.useT();
  if (error === null || error === undefined) return null;
  const text = mayHaveBeenApplied(error) ? (maybe ?? t('maybeApplied')) : actionErrorText(t, error);
  return <Banner tone="problem" announce="assertive" icon={<WarningCircle size={18} />} title={text} className="team-dialog-banner" />;
}

// ---- dialogs ---------------------------------------------------------------------------------------------------------------

export interface ConfirmDialogProps {
  title: ReactNode;
  children?: ReactNode;
  confirmLabel: string;
  onConfirm: () => void;
  onClose: () => void;
  busy: boolean;
  error: unknown;
  /** The confirmation of something that cannot be undone (an alert dialog). */
  destructive?: boolean;
}

/** Confirmation: Escape and "Отмена" close it, focus returns to whatever opened it (the kit's dialog does that). */
export function ConfirmDialog({ title, children, confirmLabel, onConfirm, onClose, busy, error, destructive = true }: ConfirmDialogProps) {
  const t = messages.useT();
  return (
    <Dialog
      open
      onClose={busy ? () => undefined : onClose}
      title={title}
      role={destructive ? 'alertdialog' : 'dialog'}
      actions={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>{t('cancel')}</Button>
          <Button variant="primary" loading={busy} onClick={onConfirm}>{confirmLabel}</Button>
        </>
      }
    >
      {children}
      <ActionError error={error} />
    </Dialog>
  );
}

export interface FormDialogProps {
  title: ReactNode;
  children: ReactNode;
  submitLabel: string;
  onSubmit: () => void;
  onClose: () => void;
  busy: boolean;
  error?: unknown;
}

/** A dialog around a <form>: Enter submits, the submit button sits in the dialog's action row. */
export function FormDialog({ title, children, submitLabel, onSubmit, onClose, busy, error }: FormDialogProps) {
  const t = messages.useT();
  const formId = useId();
  const submit = (e: FormEvent): void => {
    e.preventDefault();
    if (!busy) onSubmit();
  };
  return (
    <Dialog
      open
      onClose={busy ? () => undefined : onClose}
      title={title}
      dismissOnBackdrop={false}
      actions={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>{t('cancel')}</Button>
          <Button variant="primary" type="submit" form={formId} loading={busy}>{submitLabel}</Button>
        </>
      }
    >
      <form id={formId} className="team-form" onSubmit={submit} noValidate>
        {children}
        <ActionError error={error} />
      </form>
    </Dialog>
  );
}

// ---- the scope picker -------------------------------------------------------------------------------------------------------

export interface ScopePickerProps {
  value: EnvScope;
  onChange: (value: EnvScope) => void;
  error?: string | undefined;
}

/** "Все окружения" or a chosen set. Groups of checkboxes in a fieldset: keyboard and screen readers get the native behaviour. */
export function ScopePicker({ value, onChange, error }: ScopePickerProps) {
  const t = messages.useT();
  const { company } = useSession();
  const envs = company?.environments ?? [];
  const all = value === null;
  const chosen = new Set(value ?? envs.map((e) => e.id));
  const toggle = (id: string, on: boolean): void => {
    const next = new Set(chosen);
    if (on) next.add(id);
    else next.delete(id);
    onChange(envs.filter((e) => next.has(e.id)).map((e) => e.id));
  };
  const errorId = useId();
  return (
    <fieldset className="team-fieldset" aria-describedby={error === undefined ? undefined : errorId}>
      <legend>{t('scopeLegend')}</legend>
      <Checkbox label={t('scopeAllLabel')} checked={all} onChange={(e) => { onChange(e.target.checked ? null : envs.map((x) => x.id)); }} />
      {envs.map((env) => (
        <Checkbox key={env.id} label={env.name} checked={all || chosen.has(env.id)} disabled={all} onChange={(e) => { toggle(env.id, e.target.checked); }} />
      ))}
      {error !== undefined && (
        <div id={errorId} className="dz-field-error" role="alert">
          <WarningCircle size={14} aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}
    </fieldset>
  );
}

/** A link to another screen of the panel: a real anchor (open in a new tab works), the click goes through the router. */
export function PageLink({ to, children }: { to: string; children: ReactNode }) {
  const navigate = useNavigate();
  return (
    <a
      href={to}
      onClick={(e) => {
        if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        void navigate({ to });
      }}
    >
      {children}
    </a>
  );
}
