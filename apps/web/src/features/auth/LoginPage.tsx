import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Card } from '@dozor/ui/card';
import { Checkbox } from '@dozor/ui/checkbox';
import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { Eye } from '@phosphor-icons/react/dist/ssr/Eye';
import { GithubLogo } from '@phosphor-icons/react/dist/ssr/GithubLogo';
import { GoogleLogo } from '@phosphor-icons/react/dist/ssr/GoogleLogo';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { Link, useNavigate, useRouterState } from '@tanstack/react-router';
import { useMemo, useRef, useState, type FormEvent } from 'react';
import { isApiError, safeNextPath, useActionKey, useSessionActions, useSessionState } from '../../app/public';
import { MfaChallengeCard } from './MfaChallengeCard';
import { PasswordRequirements } from './PasswordRequirements';
import { landingPath, useLanding } from './landing';
import { messages } from './messages';
import type { AuthProvider, AuthSource } from './source';
import { useAuthSource } from './useAuthSource';
import { fieldErrorFrom, isUnknownOutcome, mapAuthError, markOAuthPending, rememberPendingEmail, rememberPendingSignupPassword, validateEmail, validateLoginPassword, validateNewPassword } from './validation';
import './auth.css';

export interface LoginViewProps {
  readonly source: AuthSource;
  readonly onExternalRedirect?: (url: string) => void;
}

export function LoginView({ source, onExternalRedirect }: LoginViewProps) {
  const t = messages.useT();
  const navigate = useNavigate();
  const sessionActions = useSessionActions();
  const sessionState = useSessionState();
  const land = useLanding();
  const searchStr = useRouterState({ select: (s) => s.location.searchStr });
  const pathname = useRouterState({ select: (s) => s.location.pathname });

  const safeNext = useMemo(() => {
    const raw = new URLSearchParams(searchStr).get('next');
    return safeNextPath(raw);
  }, [searchStr]);

  const signupKey = useActionKey();
  const loginKey = useActionKey();

  const [signupEmail, setSignupEmail] = useState('');
  const [signupPassword, setSignupPassword] = useState('');
  const [signupEmailError, setSignupEmailError] = useState<string | null>(null);
  const [signupPasswordError, setSignupPasswordError] = useState<string | null>(null);
  const [signupFormError, setSignupFormError] = useState<string | null>(null);
  const [signupLeaked, setSignupLeaked] = useState(false);
  const [signupLoading, setSignupLoading] = useState(false);

  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [loginEmailError, setLoginEmailError] = useState<string | null>(null);
  const [loginPasswordError, setLoginPasswordError] = useState<string | null>(null);
  const [loginFormError, setLoginFormError] = useState<string | null>(null);
  const [loginLoading, setLoginLoading] = useState(false);
  const [remember, setRemember] = useState(false);

  const [mfaTicket, setMfaTicket] = useState<string | null>(null);

  const signupEmailRef = useRef<HTMLInputElement>(null);
  const signupPasswordRef = useRef<HTMLInputElement>(null);
  const loginEmailRef = useRef<HTMLInputElement>(null);
  const loginPasswordRef = useRef<HTMLInputElement>(null);

  // an account without a company goes to the wizard (T-375 D4)
  const destination = landingPath(sessionState, safeNext);

  const completeSignIn = async (): Promise<void> => {
    await sessionActions.signedIn();
    land(safeNext);
  };

  if (mfaTicket !== null) {
    return (
      <MfaChallengeCard
        ticket={mfaTicket}
        source={source}
        onAuthenticated={completeSignIn}
        onCancel={() => {
          setMfaTicket(null);
          setLoginPassword('');
        }}
      />
    );
  }

  const handleOAuth = (provider: AuthProvider): void => {
    markOAuthPending(provider);
    const url = source.oauthAuthorizeUrl(provider, safeNext);
    if (url.startsWith('/auth/oauth/')) {
      void navigate({ href: url });
      return;
    }
    if (onExternalRedirect !== undefined) {
      onExternalRedirect(url);
      return;
    }
    window.location.assign(url);
  };

  const onSignupSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (signupLoading) return;
    const eErr = validateEmail(signupEmail);
    const pErr = validateNewPassword(signupPassword, signupEmail);
    setSignupEmailError(eErr === null ? null : t(eErr));
    setSignupPasswordError(pErr === null ? null : t(pErr));
    setSignupFormError(null);
    setSignupLeaked(false);
    if (eErr !== null) {
      signupEmailRef.current?.focus();
      return;
    }
    if (pErr !== null) {
      signupPasswordRef.current?.focus();
      return;
    }
    const cleanEmail = signupEmail.trim();
    const passwordValue = signupPassword;
    setSignupLoading(true);
    try {
      await source.signup({ email: cleanEmail, password: passwordValue }, signupKey.key());
      signupKey.settle();
      setSignupPassword('');
      // the address goes by sessionStorage, not by the URL (history, logs, Referer)
      rememberPendingEmail(cleanEmail);
      // in memory only, for the code screen (see validation.ts)
      rememberPendingSignupPassword(cleanEmail, passwordValue);
      const qs = new URLSearchParams();
      if (safeNext !== null) qs.set('next', safeNext);
      void navigate({ href: qs.size > 0 ? `/verify-email?${qs.toString()}` : '/verify-email' });
    } catch (error) {
      signupKey.settle(error);
      if (!isUnknownOutcome(error)) setSignupPassword('');
      const msgKey = mapAuthError(error, 'signup');
      if (isApiError(error, 'password_leaked')) {
        setSignupLeaked(true);
        setSignupPasswordError(t(msgKey));
        signupPasswordRef.current?.focus();
      } else if (isApiError(error, 'password_weak') || fieldErrorFrom(error)?.field === 'password') {
        setSignupPasswordError(t(fieldErrorFrom(error)?.key ?? msgKey));
        signupPasswordRef.current?.focus();
      } else if (fieldErrorFrom(error)?.field === 'email') {
        setSignupEmailError(t('errEmailInvalid'));
        signupEmailRef.current?.focus();
      } else {
        setSignupFormError(t(msgKey));
      }
    } finally {
      setSignupLoading(false);
    }
  };

  const onLoginSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (loginLoading) return;
    const eErr = validateEmail(loginEmail);
    const pErr = validateLoginPassword(loginPassword);
    setLoginEmailError(eErr === null ? null : t(eErr));
    setLoginPasswordError(pErr === null ? null : t(pErr));
    setLoginFormError(null);
    if (eErr !== null) {
      loginEmailRef.current?.focus();
      return;
    }
    if (pErr !== null) {
      loginPasswordRef.current?.focus();
      return;
    }
    const cleanEmail = loginEmail.trim();
    const passwordValue = loginPassword;
    setLoginLoading(true);
    try {
      const outcome = await source.login({ email: cleanEmail, password: passwordValue, remember }, loginKey.key());
      loginKey.settle();
      setLoginPassword('');
      if (outcome.kind === 'mfa') {
        setMfaTicket(outcome.mfaTicket);
        return;
      }
      await completeSignIn();
    } catch (error) {
      loginKey.settle(error);
      if (isUnknownOutcome(error)) {
        // the sign-in may have been done (the cookie set) although the answer was lost: read the session again, keep the form for a safe retry
        setLoginFormError(t(mapAuthError(error, 'login')));
        try { await sessionActions.signedIn(); } catch { /* still signed out: the message above stands */ }
        return;
      }
      setLoginPassword('');
      if (isApiError(error, 'email_not_verified')) {
        rememberPendingEmail(cleanEmail);
        const qs = new URLSearchParams();
        if (safeNext !== null) qs.set('next', safeNext);
        void navigate({ href: qs.size > 0 ? `/verify-email?${qs.toString()}` : '/verify-email' });
        return;
      }
      setLoginFormError(t(mapAuthError(error, 'login')));
      loginEmailRef.current?.focus();
    } finally {
      setLoginLoading(false);
    }
  };

  const isSignupPath = pathname === '/signup';

  return (
    <div className="auth-bare-wrap">
      <div className="auth-split">
        <section className="auth-pane" aria-labelledby="signup-heading">
          <div className="auth-brand">
            <span className="auth-brand-mark">
              <Eye size={17} weight="fill" aria-hidden="true" />
            </span>
            <span className="auth-brand-name">{t('brand')}</span>
          </div>

          {sessionState.status === 'authenticated' && (
            <Banner
              tone="notice"
              title={t('alreadySignedInNotice')}
              action={
                <Button variant="secondary" onClick={() => { void navigate({ href: destination }); }}>
                  {t('goToApp')}
                </Button>
              }
            />
          )}

          <div className="auth-header">
            <h1 id="signup-heading" className="auth-title">{t('signupHeading')}</h1>
            <p className="auth-subtitle">{t('signupSubtitle')}</p>
          </div>

          <div className="auth-oauth-grid">
            <Button
              type="button"
              variant="secondary"
              icon={<GithubLogo size={16} aria-hidden="true" />}
              onClick={() => { handleOAuth('github'); }}
            >
              {t('oauthGithub')}
            </Button>
            <Button
              type="button"
              variant="secondary"
              icon={<GoogleLogo size={16} aria-hidden="true" />}
              onClick={() => { handleOAuth('google'); }}
            >
              {t('oauthGoogle')}
            </Button>
          </div>

          <div className="auth-divider">{t('orEmail')}</div>

          {signupFormError !== null && (
            <Banner tone="problem" announce="assertive" icon={<Warning size={18} />} title={signupFormError} />
          )}

          <form className="auth-form" onSubmit={(e) => { void onSignupSubmit(e); }} noValidate>
            <Field label={t('workEmail')} error={signupEmailError} required>
              {(control) => (
                <Input
                  {...control}
                  ref={signupEmailRef}
                  type="email"
                  autoComplete="username"
                  autoFocus={isSignupPath}
                  placeholder={t('emailPlaceholder')}
                  value={signupEmail}
                  onChange={(e) => {
                    setSignupEmail(e.target.value);
                    if (signupEmailError !== null) setSignupEmailError(null);
                  }}
                />
              )}
            </Field>

            <Field label={t('passwordLabel')} error={signupPasswordError} required>
              {(control) => (
                <Input
                  {...control}
                  ref={signupPasswordRef}
                  type="password"
                  autoComplete="new-password"
                  value={signupPassword}
                  onChange={(e) => {
                    setSignupPassword(e.target.value);
                    if (signupPasswordError !== null) setSignupPasswordError(null);
                    if (signupLeaked) setSignupLeaked(false);
                  }}
                />
              )}
            </Field>

            <PasswordRequirements password={signupPassword} email={signupEmail} serverLeaked={signupLeaked} />

            <Button type="submit" variant="primary" block loading={signupLoading}>
              {t('continueBtn')}
            </Button>
          </form>

          <p className="auth-footer-meta">
            {t('alreadyHaveAccount')}{' '}
            <button
              type="button"
              className="auth-link-button"
              onClick={() => { loginEmailRef.current?.focus(); }}
            >
              {t('signInLink')}
            </button>
            {' · '}
            {t('gotInvite')}{' '}
            <Link to="/invites/accept" className="auth-link">
              {t('acceptInviteLink')}
            </Link>
          </p>
        </section>

        <section className="auth-pane auth-pane-surface" aria-labelledby="login-heading">
          <Card kicker={t('loginKicker')} title={t('loginHeading')} titleLevel={2} elevation="sm">
            <div id="login-heading" className="dz-sr-only">{t('loginHeading')}</div>
            {loginFormError !== null && (
              <Banner tone="problem" announce="assertive" icon={<Warning size={18} />} title={loginFormError} />
            )}

            <form className="auth-form" onSubmit={(e) => { void onLoginSubmit(e); }} noValidate>
              <Field label={t('emailLabel')} error={loginEmailError} required>
                {(control) => (
                  <Input
                    {...control}
                    ref={loginEmailRef}
                    type="email"
                    autoComplete="username"
                    autoFocus={!isSignupPath}
                    placeholder={t('emailPlaceholder')}
                    value={loginEmail}
                    onChange={(e) => {
                      setLoginEmail(e.target.value);
                      if (loginEmailError !== null) setLoginEmailError(null);
                    }}
                  />
                )}
              </Field>

              <Field label={t('passwordLabel')} error={loginPasswordError} required>
                {(control) => (
                  <Input
                    {...control}
                    ref={loginPasswordRef}
                    type="password"
                    autoComplete="current-password"
                    value={loginPassword}
                    onChange={(e) => {
                      setLoginPassword(e.target.value);
                      if (loginPasswordError !== null) setLoginPasswordError(null);
                    }}
                  />
                )}
              </Field>

              <Checkbox label={t('rememberLabel')} checked={remember} disabled={loginLoading} onChange={(e) => { setRemember(e.target.checked); }} />

              <div className="auth-row-between">
                <Link to="/forgot-password" className="auth-link">
                  {t('forgotPasswordLink')}
                </Link>
              </div>

              <Button type="submit" variant="primary" block loading={loginLoading}>
                {t('signInBtn')}
              </Button>
            </form>

            <p className="auth-footer-meta">{t('loginMfaHint')}</p>
          </Card>
        </section>
      </div>
    </div>
  );
}

export default function LoginPage() {
  const source = useAuthSource();
  return source === null ? null : <LoginView source={source} />;
}
