import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { CircleNotch } from '@phosphor-icons/react/dist/ssr/CircleNotch';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { useNavigate, useParams, useRouterState } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { isAbort, safeNextPath, useActionKey, useSessionActions } from '../../app/public';
import { MfaChallengeCard } from './MfaChallengeCard';
import { messages } from './messages';
import type { AuthProvider, AuthSource } from './source';
import { useAuthSource } from './useAuthSource';
import { mapAuthError } from './validation';
import './auth.css';

function parseProvider(raw: string | undefined): AuthProvider | null {
  return raw === 'github' || raw === 'google' ? raw : null;
}

export function OAuthCallbackView({ source }: { readonly source: AuthSource }) {
  const t = messages.useT();
  const navigate = useNavigate();
  const sessionActions = useSessionActions();
  const actionKey = useActionKey();
  const params = useParams({ strict: false }) as { readonly provider?: string };
  const searchStr = useRouterState({ select: (s) => s.location.searchStr });

  const provider = parseProvider(params.provider);
  const query = useMemo(() => new URLSearchParams(searchStr), [searchStr]);
  const code = query.get('code');
  const state = query.get('state');
  const safeNext = useMemo(() => safeNextPath(query.get('next')), [query]);

  const [mfaTicket, setMfaTicket] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const completeRef = useRef<() => Promise<void>>(async () => undefined);
  completeRef.current = async () => {
    await sessionActions.signedIn();
    void navigate({ href: safeNext ?? '/' });
  };

  useEffect(() => {
    if (provider === null) {
      setErrorMsg(t('oauthUnsupportedProvider'));
      return undefined;
    }
    if (code === null || code === '' || state === null || state === '') {
      setErrorMsg(t('oauthMissingParams'));
      return undefined;
    }
    const controller = new AbortController();
    setErrorMsg(null);
    void source
      .oauthCallback(provider, { code, state }, actionKey.key(), controller.signal)
      .then(async (outcome) => {
        actionKey.settle();
        if (controller.signal.aborted) return;
        if (outcome.kind === 'mfa') {
          setMfaTicket(outcome.mfaTicket);
          return;
        }
        await completeRef.current();
      })
      .catch((error: unknown) => {
        if (isAbort(error) || controller.signal.aborted) return;
        actionKey.settle(error);
        setErrorMsg(t(mapAuthError(error, 'login')));
      });
    return () => { controller.abort(); };
  }, [provider, code, state, source, actionKey, attempt, t]);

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
        {errorMsg !== null ? (
          <>
            <Banner tone="problem" announce="assertive" icon={<Warning size={18} />} title={errorMsg} />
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
