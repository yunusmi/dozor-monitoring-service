import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { ArrowLeft } from '@phosphor-icons/react/dist/ssr/ArrowLeft';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { Link, useNavigate, useRouterState } from '@tanstack/react-router';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { isApiError, useActionKey } from '../../app/public';
import { PasswordRequirements } from './PasswordRequirements';
import { messages } from './messages';
import type { AuthSource } from './source';
import { useAuthSource } from './useAuthSource';
import { fieldErrorFrom, isUnknownOutcome, mapAuthError, readFragmentToken, validateConfirmPassword, validateNewPassword } from './validation';
import './auth.css';

// Module level, so a second invocation of the initializer of the same mount (StrictMode) still sees a token that was already stripped.
let capturedToken: string | null = null;

function captureResetToken(routerHash: string): string | null {
  const fromAddress = readFragmentToken(window.location.hash) ?? readFragmentToken(routerHash);
  if (fromAddress !== null) {
    capturedToken = fromAddress;
    // before any request or render: the fragment leaves the history entry (the router state is cleaned by the effect)
    window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.search}`);
  }
  return capturedToken;
}

function dropResetToken(): void {
  capturedToken = null;
}

export function ResetPasswordView({ source }: { readonly source: AuthSource }) {
  const t = messages.useT();
  const navigate = useNavigate();
  const actionKey = useActionKey();
  const searchStr = useRouterState({ select: (s) => s.location.searchStr });

  const routerHash = useRouterState({ select: (s) => s.location.hash });

  // The token comes in the address fragment (`#token=`): it never reaches a server in a request line, Referer or access log. It is read
  // once, before anything is rendered or sent, and the address is cleaned at once (history, screen sharing); the page then lives on the
  // state. An old link with `?token=` is never used (the query was logged on the way): it is shown as expired.
  const [token] = useState(() => captureResetToken(routerHash));
  const [legacyQuery] = useState(() => token === null && new URLSearchParams(searchStr).has('token'));
  useEffect(() => {
    if (searchStr.includes('token') || routerHash.includes('token')) void navigate({ to: '.', search: {}, hash: '', replace: true });
  }, [searchStr, routerHash, navigate]);
  useEffect(() => dropResetToken, []);

  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [serverLeaked, setServerLeaked] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [done, setDone] = useState(false);

  const passwordRef = useRef<HTMLInputElement>(null);
  const confirmRef = useRef<HTMLInputElement>(null);

  if (token === null) {
    return (
      <div className="auth-bare-wrap">
        <section className="auth-card-shell" aria-labelledby="reset-heading">
          <Link to="/login" className="auth-back-link">
            <ArrowLeft size={15} aria-hidden="true" />
            {t('backToLogin')}
          </Link>
          <div className="auth-header">
            <h1 id="reset-heading" className="auth-title">{legacyQuery ? t('resetExpiredTitle') : t('resetInvalidTokenTitle')}</h1>
            <p className="auth-subtitle">{legacyQuery ? t('resetExpiredText') : t('resetInvalidTokenText')}</p>
          </div>
          <div className="auth-actions">
            <Button variant="primary" onClick={() => { void navigate({ to: '/forgot-password' }); }}>
              {t('resetRequestNewLink')}
            </Button>
          </div>
        </section>
      </div>
    );
  }

  if (done) {
    return (
      <div className="auth-bare-wrap">
        <section className="auth-card-shell" aria-labelledby="reset-heading">
          <div className="auth-header">
            <h1 id="reset-heading" className="auth-title">{t('resetSuccessTitle')}</h1>
            <p className="auth-subtitle">{t('resetSuccessText')}</p>
          </div>
          <div className="auth-actions">
            <Button variant="primary" onClick={() => { void navigate({ to: '/login' }); }}>
              {t('signInBtn')}
            </Button>
          </div>
        </section>
      </div>
    );
  }

  const onSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (submitting) return;
    const pErr = validateNewPassword(password);
    const cErr = validateConfirmPassword(password, confirm);
    setPasswordError(pErr === null ? null : t(pErr));
    setConfirmError(cErr === null ? null : t(cErr));
    setFormError(null);
    setServerLeaked(false);
    if (pErr !== null) {
      passwordRef.current?.focus();
      return;
    }
    if (cErr !== null) {
      confirmRef.current?.focus();
      return;
    }
    const nextPassword = password;
    setSubmitting(true);
    try {
      await source.resetPassword({ token, password: nextPassword }, actionKey.key());
      actionKey.settle();
      setPassword('');
      setConfirm('');
      setDone(true);
    } catch (error) {
      actionKey.settle(error);
      // an unknown outcome keeps the form, so a retry replays the same body under the same Idempotency-Key
      if (!isUnknownOutcome(error)) {
        setPassword('');
        setConfirm('');
      }
      const msgKey = mapAuthError(error, 'reset');
      if (isApiError(error, 'password_leaked')) {
        setServerLeaked(true);
        setPasswordError(t(msgKey));
        passwordRef.current?.focus();
      } else if (isApiError(error, 'password_weak') || fieldErrorFrom(error)?.field === 'password') {
        setPasswordError(t(fieldErrorFrom(error)?.key ?? msgKey));
        passwordRef.current?.focus();
      } else {
        setFormError(t(msgKey));
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="auth-bare-wrap">
      <section className="auth-card-shell" aria-labelledby="reset-heading">
        <Link to="/login" className="auth-back-link">
          <ArrowLeft size={15} aria-hidden="true" />
          {t('backToLogin')}
        </Link>

        <div className="auth-header">
          <h1 id="reset-heading" className="auth-title">{t('resetHeading')}</h1>
          <p className="auth-subtitle">{t('resetSubtitle')}</p>
        </div>

        {formError !== null && (
          <Banner tone="problem" announce="assertive" icon={<Warning size={18} />} title={formError} />
        )}

        <form className="auth-form" onSubmit={(e) => { void onSubmit(e); }} noValidate>
          {/* the address is not known on this screen (only the token); an empty username lets a password manager pair the new password with the account */}
          <input type="text" name="username" autoComplete="username" value="" readOnly hidden tabIndex={-1} aria-hidden="true" />
          <Field label={t('passwordLabel')} error={passwordError} required>
            {(control) => (
              <Input
                {...control}
                ref={passwordRef}
                type="password"
                autoComplete="new-password"
                autoFocus
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                  if (passwordError !== null) setPasswordError(null);
                  if (serverLeaked) setServerLeaked(false);
                }}
              />
            )}
          </Field>

          <PasswordRequirements password={password} showChecklist serverLeaked={serverLeaked} />

          <Field label={t('confirmPasswordLabel')} error={confirmError} required>
            {(control) => (
              <Input
                {...control}
                ref={confirmRef}
                type="password"
                autoComplete="new-password"
                value={confirm}
                onChange={(e) => {
                  setConfirm(e.target.value);
                  if (confirmError !== null) setConfirmError(null);
                }}
              />
            )}
          </Field>

          <Button type="submit" variant="primary" loading={submitting}>
            {t('savePasswordBtn')}
          </Button>
        </form>
      </section>
    </div>
  );
}

export default function ResetPasswordPage() {
  const source = useAuthSource();
  return source === null ? null : <ResetPasswordView source={source} />;
}
