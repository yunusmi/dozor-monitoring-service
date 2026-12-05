import { EmptyState } from '@dozor/ui/empty-state';
import { Button } from '@dozor/ui/button';
import { Lock } from '@phosphor-icons/react/dist/ssr/Lock';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { useRouter } from '@tanstack/react-router';
import { useEffect } from 'react';
import { ErrorScreen } from '../../features/states/ErrorScreen';
import { appMessages } from '../i18n/app-messages';
import { reportError } from '../report';
import { useServices, useSessionState } from '../services';
import { ForbiddenError, SessionLoadError, SignedOutError, safeNextPath } from './guards';

const ONBOARDING_PATH = '/onboarding';

/** X8: the boundaries. They sit INSIDE the shell when a screen fails (the rest of the app keeps working). */

// The wording and the look of both come from the one X8 screen (features/states/ErrorScreen); the app only picks which one.
export function NotFoundPage() {
  return <ErrorScreen kind="notFound" />;
}

export function ForbiddenPage() {
  const state = useSessionState();
  const router = useRouter();
  const { registry } = useServices();
  const noCompany = state.status === 'authenticated' && state.company === null;
  // An account without a company has nothing to open but the wizard (O2-O4): it creates or joins one there. Only when the app has
  // the route; a user WITH a company is never sent there (a role denial stays a denial).
  const wizard = registry.routes.find((r) => r.path === ONBOARDING_PATH && r.access.kind === 'signed-in');
  const toWizard = noCompany && wizard !== undefined;
  useEffect(() => {
    if (toWizard) void router.navigate({ href: ONBOARDING_PATH, replace: true });
  }, [toWizard, router]);
  return <ErrorScreen kind={noCompany ? 'noCompany' : 'forbidden'} />;
}

export function SignedOutPage() {
  const t = appMessages.useT();
  const router = useRouter();
  const { registry } = useServices();
  // The guard redirects to a sign-in route by itself; this screen is for when it was told not to (or the route is not at the usual
  // path). A public sign-in route that exists is offered, so the user is never left without a way forward.
  const login = registry.routes.find((r) => r.access.kind === 'public' && r.path === '/login');
  // The page the user was on comes back after sign-in, checked the way the router guard checks it (same origin, no loops).
  const next = safeNextPath(router.state.location.href);
  const target = login === undefined ? null : next === null || next === login.path ? login.path : `${login.path}?next=${encodeURIComponent(next)}`;
  return (
    <EmptyState
      icon={<Lock size={28} />}
      titleLevel={2}
      title={t('signedOutTitle')}
      description={t('signedOutText')}
      {...(target === null ? {} : { action: <Button variant="primary" onClick={() => { void router.navigate({ href: target }); }}>{t('signIn')}</Button> })}
    />
  );
}

export function PendingPage() {
  const t = appMessages.useT();
  return <p role="status" className="dz-text-muted app-pending">{t('loading')}</p>;
}

export function ErrorPage({ error, reset }: { error: unknown; reset?: () => void }) {
  const t = appMessages.useT();
  const router = useRouter();
  const { session } = useServices();
  const expected = error instanceof ForbiddenError || error instanceof SignedOutError;
  useEffect(() => {
    // Denials are normal answers; anything else is a bug or an outage and must reach the error monitoring.
    if (!expected) reportError(error);
  }, [error, expected]);
  if (error instanceof ForbiddenError) return <ForbiddenPage />;
  if (error instanceof SignedOutError) return <SignedOutPage />;
  const isSession = error instanceof SessionLoadError;
  const retry = (): void => {
    // A failed bootstrap stays failed until it is loaded again; the router guard then waits for that load.
    if (isSession) void session.load();
    reset?.();
    void router.invalidate();
  };
  return (
    <EmptyState
      icon={<Warning size={28} />}
      titleLevel={2}
      title={t(isSession ? 'sessionErrorTitle' : 'errorTitle')}
      description={t(isSession ? 'sessionErrorText' : 'errorText')}
      action={<Button variant="secondary" onClick={retry}>{t('retry')}</Button>}
    />
  );
}
