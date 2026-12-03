import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { CircleNotch } from '@phosphor-icons/react/dist/ssr/CircleNotch';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { useNavigate, useParams, useRouterState } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { isAbort, safeNextPath, useActionKey, useSessionActions } from '../../app/public';
import { MfaChallengeCard } from './MfaChallengeCard';
import { messages, type AuthMessageKey } from './messages';
import type { AuthProvider, AuthSource } from './source';
import { useAuthSource } from './useAuthSource';
import { mapAuthError } from './validation';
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
  const { key: nextKey, settle } = useActionKey();
  const params: { readonly provider?: string } = useParams({ strict: false });
  const searchStr = useRouterState({ select: (s) => s.location.searchStr });

  const provider = parseProvider(providerProp ?? params.provider);
  const query = useMemo(() => new URLSearchParams(searchStr), [searchStr]);
  const code = query.get('code');
  const state = query.get('state');
  const safeNext = useMemo(() => safeNextPath(query.get('next')), [query]);

  const [mfaTicket, setMfaTicket] = useState<string | null>(null);
  const [errorKey, setErrorKey] = useState<AuthMessageKey | null>(null);
  const [attempt, setAttempt] = useState(0);
  const completeRef = useRef<() => Promise<void>>(() => Promise.resolve());
  completeRef.current = async () => {
    await sessionActions.signedIn();
    void navigate({ href: safeNext ?? '/' });
  };

  // The one-time code of the provider can be used once: the exchange is sent once per (code, state, attempt), never again because the
  // effect ran twice (StrictMode) or the component re-rendered, and it is not aborted by the cleanup of that first run.
  const startedRef = useRef<string | null>(null);
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    if (provider === null) {
      setErrorKey('oauthUnsupportedProvider');
      return;
    }
    if (code === null || code === '' || state === null || state === '') {
      setErrorKey('oauthMissingParams');
      return;
    }
    const id = `${provider}:${code}:${state}:${attempt}`;
    if (startedRef.current === id) return;
    startedRef.current = id;
    setErrorKey(null);
    source
      .oauthCallback(provider, { code, state }, nextKey())
      .then(async (outcome) => {
        settle();
        if (!mountedRef.current) return;
        if (outcome.kind === 'mfa') {
          setMfaTicket(outcome.mfaTicket);
          return;
        }
        await completeRef.current();
      })
      .catch((error: unknown) => {
        if (isAbort(error)) return;
        settle(error);
        if (mountedRef.current) setErrorKey(mapAuthError(error, 'login'));
      });
  }, [provider, code, state, source, nextKey, settle, attempt]);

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
              {provider !== null && code !== null && state !== null && (
                <Button variant="secondary" onClick={() => { setAttempt((a) => a + 1); }}>
                  {t('retryBtn')}
                </Button>
              )}
              <Button variant="primary" onClick={() => { void navigate({ to: '/login' }); }}>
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
  return <OAuthCallbackView source={source} />;
}
