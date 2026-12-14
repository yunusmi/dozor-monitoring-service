import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { Tag } from '@dozor/ui/tag';
import { CircleNotch } from '@phosphor-icons/react/dist/ssr/CircleNotch';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { Link, useNavigate, useRouterState } from '@tanstack/react-router';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { isAbort, isApiError, useActionKey, useSessionActions, useSessionState } from '../../app/public';
import { PasswordRequirements } from './PasswordRequirements';
import { messages, type AuthMessageKey } from './messages';
import type { AuthSource, InvitePreview } from './source';
import { useAuthSource } from './useAuthSource';
import { captureResetToken, dropResetToken, fieldErrorFrom, isUnknownOutcome, mapAuthError, mapReadError, validateName, validateNewPassword } from './validation';
import './auth.css';

function roleLabelKey(role: string): AuthMessageKey {
  switch (role) {
    case 'owner': return 'roleOwner';
    case 'admin': return 'roleAdmin';
    case 'engineer': return 'roleEngineer';
    default: return 'roleViewer';
  }
}

export function InviteAcceptView({ source }: { readonly source: AuthSource }) {
  const t = messages.useT();
  const navigate = useNavigate();
  const sessionActions = useSessionActions();
  const sessionState = useSessionState();
  // After an unknown outcome the session is read again: if the server did apply it, the user is signed in and goes on.
  const [recheck, setRecheck] = useState(false);
  useEffect(() => {
    if (recheck && sessionState.status === 'authenticated') void navigate({ to: '/' });
  }, [recheck, sessionState.status, navigate]);
  const actionKey = useActionKey();
  const searchStr = useRouterState({ select: (s) => s.location.searchStr });
  const routerHash = useRouterState({ select: (s) => s.location.hash });

  // The token comes in the address fragment (`#token=`): it never reaches a server in a request line, Referer or access log. It is read
  // once, before anything is rendered or sent, and the address is cleaned at once (history, screen sharing); the page then lives on the
  // state. An old link with `?token=` is never used (the query was logged on the way): it is shown as expired, read once before the
  // address is cleaned.
  const entryKey = useRouterState({ select: (s) => s.location.state.__TSR_key });
  const [token] = useState(() => captureResetToken(routerHash, entryKey));
  const [legacyQuery] = useState(() => token === null && new URLSearchParams(searchStr).has('token'));
  useEffect(() => {
    if (searchStr.includes('token') || routerHash.includes('token')) void navigate({ to: '.', search: {}, hash: '', replace: true });
  }, [searchStr, routerHash, navigate]);
  useEffect(() => dropResetToken, []);

  // The address carries the token: no Referer may leave this page (links, assets, the first request after the address is cleaned).
  useEffect(() => {
    const meta = document.createElement('meta');
    meta.name = 'referrer';
    meta.content = 'no-referrer';
    document.head.appendChild(meta);
    return () => { meta.remove(); };
  }, []);

  const [preview, setPreview] = useState<InvitePreview | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(token !== null);
  const [previewError, setPreviewError] = useState<AuthMessageKey | null>(null);
  const [retryTick, setRetryTick] = useState(0);

  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [nameError, setNameError] = useState<string | null>(null);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [serverLeaked, setServerLeaked] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const nameRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (token === null) {
      setLoadingPreview(false);
      return undefined;
    }
    const controller = new AbortController();
    setLoadingPreview(true);
    setPreviewError(null);
    void source
      .getInvitePreview(token, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setPreview(data);
      })
      .catch((error: unknown) => {
        if (isAbort(error) || controller.signal.aborted) return;
        // a read: nothing was applied, so the text names the network or the server, never "may already have been applied"
        setPreviewError(mapReadError(error, 'invite'));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingPreview(false);
      });
    return () => { controller.abort(); };
  }, [token, source, retryTick]);

  if (token === null) {
    return (
      <div className="auth-bare-wrap">
        <section className="auth-card-shell" aria-labelledby="invite-heading">
          <div className="auth-header">
            <h1 id="invite-heading" className="auth-title">{legacyQuery ? t('inviteExpiredTitle') : t('inviteInvalidTitle')}</h1>
            <p className="auth-subtitle">{legacyQuery ? t('inviteExpiredText') : t('inviteInvalidText')}</p>
          </div>
          <Link to="/login" className="auth-link">{t('backToLogin')}</Link>
        </section>
      </div>
    );
  }

  if (loadingPreview) {
    return (
      <div className="auth-bare-wrap">
        <section className="auth-card-shell" aria-labelledby="invite-heading">
          <h1 id="invite-heading" className="auth-title">{t('inviteTitle')}</h1>
          <div className="auth-actions" role="status">
            <CircleNotch size={18} className="auth-icon-accent" aria-hidden="true" />
            <span>{t('inviteLoading')}</span>
          </div>
        </section>
      </div>
    );
  }

  if (preview === null) {
    // the link may be fine: only the network or the server failed (or asked to wait), so the heading must not call the invitation invalid
    const unreachable = previewError === 'errNetwork' || previewError === 'errTimeout' || previewError === 'errServer' || previewError === 'errRateLimited';
    return (
      <div className="auth-bare-wrap">
        <section className="auth-card-shell" aria-labelledby="invite-heading">
          <div className="auth-header">
            <h1 id="invite-heading" className="auth-title">{unreachable ? t('inviteUnreachableTitle') : t('inviteInvalidTitle')}</h1>
            <p className="auth-subtitle">{previewError === null ? t('inviteInvalidText') : t(previewError)}</p>
          </div>
          <div className="auth-actions">
            <Button variant="secondary" onClick={() => { setRetryTick((n) => n + 1); }}>
              {t('retryBtn')}
            </Button>
            <Link to="/login" className="auth-link">{t('backToLogin')}</Link>
          </div>
        </section>
      </div>
    );
  }

  const onSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (submitting) return;
    const nErr = validateName(name);
    const pErr = validateNewPassword(password, preview.email);
    setNameError(nErr === null ? null : t(nErr));
    setPasswordError(pErr === null ? null : t(pErr));
    setFormError(null);
    setServerLeaked(false);
    if (nErr !== null) {
      nameRef.current?.focus();
      return;
    }
    if (pErr !== null) {
      passwordRef.current?.focus();
      return;
    }
    const cleanName = name.trim();
    const pwd = password;
    setSubmitting(true);
    try {
      await source.acceptInvite(token, { name: cleanName, password: pwd }, actionKey.key());
      actionKey.settle();
      setPassword('');
      await sessionActions.signedIn();
      void navigate({ to: '/' });
    } catch (error) {
      actionKey.settle(error);
      if (isUnknownOutcome(error)) {
        // the form is kept: a retry replays the same body under the same Idempotency-Key
        setFormError(t(mapAuthError(error, 'invite')));
        if (sessionState.status !== 'authenticated') {
          setRecheck(true);
          try { await sessionActions.signedIn(); } catch { /* still signed out: the message above stands */ }
        }
        return;
      }
      setPassword('');
      const msgKey = mapAuthError(error, 'invite');
      if (isApiError(error, 'password_leaked')) {
        setServerLeaked(true);
        setPasswordError(t(msgKey));
        passwordRef.current?.focus();
      } else if (isApiError(error, 'password_weak') || fieldErrorFrom(error)?.field === 'password') {
        setPasswordError(t(fieldErrorFrom(error)?.key ?? msgKey));
        passwordRef.current?.focus();
      } else if (fieldErrorFrom(error)?.field === 'name') {
        setNameError(t('errNameRequired'));
        nameRef.current?.focus();
      } else {
        setFormError(t(msgKey));
      }
    } finally {
      setSubmitting(false);
    }
  };

  const initial = Array.from(preview.orgName.trim())[0]?.toUpperCase() ?? 'D';

  return (
    <div className="auth-bare-wrap">
      <section className="auth-card-shell" aria-labelledby="invite-heading">
        <div className="auth-org-head">
          <span className="auth-org-badge" aria-hidden="true">{initial}</span>
          <div className="auth-org-meta">
            <span className="auth-org-name">{preview.orgName}</span>
            {preview.serviceCount !== null && preview.memberCount !== null && (
              <span className="auth-org-stats">
                {t('inviteStats', { services: preview.serviceCount, members: preview.memberCount })}
              </span>
            )}
            {preview.inviterName !== null && (
              <span className="auth-org-stats">{t('inviteInvitedBy', { name: preview.inviterName })}</span>
            )}
          </div>
        </div>

        <h1 id="invite-heading" className="auth-title">{t('inviteJoinHeading')}</h1>

        {formError !== null && (
          <Banner tone="problem" announce="assertive" icon={<Warning size={18} />} title={formError} />
        )}

        <form className="auth-form" onSubmit={(e) => { void onSubmit(e); }} noValidate>
          <Field label={t('inviteNameLabel')} error={nameError} required>
            {(control) => (
              <Input
                {...control}
                ref={nameRef}
                type="text"
                autoComplete="name"
                autoFocus
                placeholder={t('inviteNamePlaceholder')}
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  if (nameError !== null) setNameError(null);
                }}
              />
            )}
          </Field>

          <Field label={t('emailLabel')}>
            {(control) => (
              <Input
                {...control}
                type="email"
                autoComplete="username"
                value={preview.email}
                readOnly
                aria-readonly="true"
              />
            )}
          </Field>

          <Field label={t('passwordLabel')} error={passwordError} required>
            {(control) => (
              <Input
                {...control}
                ref={passwordRef}
                type="password"
                autoComplete="new-password"
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                  if (passwordError !== null) setPasswordError(null);
                  if (serverLeaked) setServerLeaked(false);
                }}
              />
            )}
          </Field>

          <PasswordRequirements password={password} email={preview.email} serverLeaked={serverLeaked} />

          <div className="auth-tags">
            <Tag variant="accent">{t(roleLabelKey(preview.role))}</Tag>
            {preview.teams.map((team) => (
              <Tag key={team} variant="neutral">{team}</Tag>
            ))}
            {preview.envScope !== null && preview.envScope.length > 0 && (
              <Tag variant="neutral">{preview.envScope.join(', ')}</Tag>
            )}
            {preview.envScope !== null && preview.envScope.length === 0 && (
              <Tag variant="neutral">{t('inviteEnvScopeNone')}</Tag>
            )}
          </div>

          <Button type="submit" variant="primary" loading={submitting}>
            {t('inviteJoinBtn')}
          </Button>
        </form>
      </section>
    </div>
  );
}

export default function InviteAcceptPage() {
  const source = useAuthSource();
  return source === null ? null : <InviteAcceptView source={source} />;
}
