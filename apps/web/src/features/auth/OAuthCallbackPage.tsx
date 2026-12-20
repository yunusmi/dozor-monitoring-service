import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { CircleNotch } from '@phosphor-icons/react/dist/ssr/CircleNotch';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { useNavigate, useParams, useRouterState } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { isAbort, safeNextPath, useActionKey, useSessionActions } from '../../app/public';
import { useLanding } from './landing';
import { MfaChallengeCard } from './MfaChallengeCard';
import { messages, type AuthMessageKey } from './messages';
import type { AuthProvider, AuthSource } from './source';
import { useAuthSource } from './useAuthSource';
import { clearOAuthPending, hasOAuthPending, isTransientFailure, isUnknownOutcome, mapAuthError, markOAuthPending } from './validation';
import './auth.css';

function parseProvider(raw: string | undefined): AuthProvider | null {
  return raw === 'github' || raw === 'google' ? raw : null;
}

export interface OAuthCallbackViewProps {
  readonly source: AuthSource;
  /** The `$provider` segment of the route; the route component passes nothing and it is read from the address. */
  readonly provider?: string;
}

export function OAuthCallbackView({ source, provider: providerProp }: OAuthCallbackViewProps) {
  const t = messages.useT();
  const navigate = useNavigate();
  const sessionActions = useSessionActions();
  const land = useLanding();
  const { key: nextKey, settle } = useActionKey();
  const params: { readonly provider?: string } = useParams({ strict: false });
  const searchStr = useRouterState({ select: (s) => s.location.searchStr });

  const provider = parseProvider(providerProp ?? params.provider);
  // The one-time code and the state are copied once and the address is replaced at once, so they do not stay in the history (or in
  // a Referer, a screenshot, a shared link); the page works from the copy.
  const [captured] = useState(() => {
    const query = new URLSearchParams(searchStr);
    return { code: query.get('code'), state: query.get('state'), next: safeNextPath(query.get('next')), error: query.get('error') };
  });
  const { code, state, next: safeNext, error: providerError } = captured;
  useEffect(() => {
    if (searchStr !== '') void navigate({ to: '.', search: {}, replace: true });
  }, [searchStr, navigate]);

  const [mfaTicket, setMfaTicket] = useState<string | null>(null);
  const [errorKey, setErrorKey] = useState<AuthMessageKey | null>(null);
  const [transient, setTransient] = useState(false);
  const [attempt, setAttempt] = useState(0);
  // Login CSRF: a callback address can be planted in a victim's browser (an image, a link). The exchange starts by itself only when THIS
  // tab started the sign-in (the marker set before the redirect, see LoginPage); otherwise the user must confirm it.
  const [startedHere] = useState(() => provider !== null && hasOAuthPending(provider));
  // the marker is spent by whatever the callback does (exchange, refusal, confirmation): it never outlives this visit
  useEffect(() => {
    if (provider !== null) clearOAuthPending(provider);
  }, [provider]);
  const [confirmed, setConfirmed] = useState(false);
  // the path the server kept in its state wins over the one of the address; both go through safeNextPath
  const serverNextRef = useRef<string | null>(null);
  const completeRef = useRef<() => Promise<void>>(() => Promise.resolve());
  completeRef.current = async () => {
    await sessionActions.signedIn();
    // an account without a company goes to the wizard (T-375 D4)
    land(serverNextRef.current ?? safeNext);
  };

  // The one-time code of the provider can be used once: the exchange is sent once per (code, state, attempt), never again because the
  // effect ran twice (StrictMode) or the component re-rendered, and it is not aborted by the cleanup of that first run.
  const startedRef = useRef<string | null>(null);
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const mayExchange = startedHere || confirmed;

  useEffect(() => {
    if (provider === null) {
      setErrorKey('oauthUnsupportedProvider');
      return;
    }
    if (providerError !== null) {
      clearOAuthPending(provider);
      setErrorKey(providerError === 'access_denied' ? 'oauthDenied' : 'errOAuthFailed');
      return;
    }
    if (code === null || code === '' || state === null || state === '') {
      setErrorKey('oauthMissingParams');
      return;
    }
    if (!mayExchange) return;
    const id = `${provider}:${code}:${state}:${attempt}`;
    if (startedRef.current === id) return;
    startedRef.current = id;
    clearOAuthPending(provider); // single use
    setErrorKey(null);
    setTransient(false);
    source
      .oauthCallback(provider, { code, state }, nextKey())
      .then(async (outcome) => {
        settle();
        if (!mountedRef.current) return;
        serverNextRef.current = safeNextPath(outcome.next);
        if (outcome.kind === 'mfa') {
          setMfaTicket(outcome.mfaTicket);
          return;
        }
        await completeRef.current();
      })
      .catch((error: unknown) => {
        if (isAbort(error)) return;
        settle(error);
        if (!mountedRef.current) return;
        // a lost connection or an unknown outcome is retried as it is (same key); anything else needs a fresh start
        setTransient(isTransientFailure(error) || isUnknownOutcome(error));
        setErrorKey(mapAuthError(error, 'oauth'));
      });
  }, [provider, providerError, code, state, source, nextKey, settle, attempt, mayExchange]);

  const restart = (): void => {
    if (provider === null) {
      void navigate({ to: '/login' });
      return;
    }
    markOAuthPending(provider);
    const url = source.oauthAuthorizeUrl(provider, safeNext);
    if (url.startsWith('/auth/oauth/')) void navigate({ href: url });
    else window.location.assign(url);
  };

  const providerName = provider === 'github' ? 'GitHub' : 'Google';
  const needsConfirm = errorKey === null && !mayExchange && provider !== null;

  if (mfaTicket !== null) {
    return (
      <MfaChallengeCard
        ticket={mfaTicket}
        source={source}
        onAuthenticated={async () => { await completeRef.current(); }}
        onCancel={() => {
          setMfaTicket(null);
          void navigate({ to: '/login' });
        }}
      />
    );
  }

  return (
    <div className="auth-bare-wrap">
      <section className="auth-card-shell" aria-labelledby="oauth-heading">
        <h1 id="oauth-heading" className="auth-title">{t('oauthTitle')}</h1>
        {errorKey !== null ? (
          <>
            <Banner tone="problem" announce="assertive" icon={<Warning size={18} />} title={t(errorKey)} />
            <div className="auth-actions">
              {transient ? (
                <Button variant="secondary" onClick={() => { setAttempt((a) => a + 1); }}>
                  {t('retryBtn')}
                </Button>
              ) : (
                provider !== null && (
                  <Button variant="secondary" onClick={restart}>
                    {t('oauthRestartBtn')}
                  </Button>
                )
              )}
              <Button variant="primary" onClick={() => { void navigate({ to: '/login' }); }}>
                {t('backToLogin')}
              </Button>
            </div>
          </>
        ) : needsConfirm ? (
          <>
            <div className="auth-header">
              <h2 className="auth-title">{t('oauthConfirmTitle', { provider: providerName })}</h2>
              <p className="auth-subtitle">{t('oauthConfirmText', { provider: providerName })}</p>
            </div>
            <div className="auth-actions">
              <Button variant="primary" onClick={() => { setConfirmed(true); }}>
                {t('oauthConfirmBtn')}
              </Button>
              <Button variant="ghost" onClick={() => { void navigate({ to: '/login' }); }}>
                {t('backToLogin')}
              </Button>
            </div>
          </>
        ) : (
          <div className="auth-actions" role="status">
            <CircleNotch size={18} className="auth-icon-accent" aria-hidden="true" />
            <span>{t('oauthConnecting')}</span>
          </div>
        )}
      </section>
    </div>
  );
}

export default function OAuthCallbackPage() {
  const source = useAuthSource();
  return source === null ? null : <OAuthCallbackView source={source} />;
}
