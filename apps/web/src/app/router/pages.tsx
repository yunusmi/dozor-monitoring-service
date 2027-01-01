import { useRouter } from '@tanstack/react-router';
import { useEffect } from 'react';
import { ErrorScreen } from '../../features/states/ErrorScreen';
import { UpdateRequiredError } from '../../features/states/update';
import { appMessages } from '../i18n/app-messages';
import { reportError } from '../report';
import { useServices, useSessionState } from '../services';
import { ForbiddenError, ONBOARDING_PATH, SessionLoadError, SignedOutError } from './guards';

/**
 * X8: the boundaries. Inside the shell when a screen fails (the menu stays and the rest of the app keeps working), on the whole window
 * when there is no shell to show. The words and the look come from the one set of error pages (features/states/ErrorScreen, ERRORS.md);
 * the app only picks which one.
 */
export function NotFoundPage() {
  return <ErrorScreen kind="notFound" />;
}

/** The not-found page on the whole window: an unknown address without a session, or outside every layout. */
export function NotFoundScreen() {
  return <ErrorScreen kind="notFound" placement="screen" />;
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

/**
 * 401: the session is over and the screen cannot be shown. The guard redirects to a sign-in route by itself; this page is for when it
 * was told not to (or the route is not at the usual path). "Войти" brings the person back to this address (safeNextPath).
 */
export function SignedOutPage() {
  return <ErrorScreen kind="signedOut" placement="screen" />;
}

export function PendingPage() {
  const t = appMessages.useT();
  return <p role="status" className="dz-text-muted app-pending">{t('loading')}</p>;
}

export function ErrorPage({ error, reset, placement }: { error: unknown; reset?: () => void; placement?: 'screen' | 'panel' }) {
  const router = useRouter();
  const { session } = useServices();
  // a release that removed the code of this screen is expected too: the page asks to refresh, nothing is broken
  const expected = error instanceof ForbiddenError || error instanceof SignedOutError || error instanceof UpdateRequiredError;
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
  // A failed session load is read by its cause: a 429 waits for Retry-After, a 502-504 or a lost link checks by itself. Details of the
  // failure never reach the page (ERRORS.md).
  const cause = isSession ? (error.cause ?? error) : error;
  return <ErrorScreen kind="server" error={cause} onRetry={retry} {...(placement === undefined ? {} : { placement })} />;
}
