import { useNavigate } from '@tanstack/react-router';
import { useCallback, useEffect, useState } from 'react';
import { useSessionState } from '../../app/public';

/** The wizard of a person without a company (O2-O4, feature `onboarding`). */
export const ONBOARDING_PATH = '/onboarding';

type SessionState = ReturnType<typeof useSessionState>;

/**
 * Where a person goes once signed in: the safe `next` they came for, else the overview, or the wizard for an account without a
 * company. T-375 D4: the first sign-in (sign-up, verify-email) went to `/`, whose guard refused an account without a company with a
 * ForbiddenError (logged in the console) before the "no access" screen forwarded to the wizard. A `next` is kept as it is: it may be a
 * page open to anybody signed in (an invitation, the profile); a page that needs a company is still forwarded to the wizard by the app.
 */
export function landingPath(state: SessionState, next: string | null): string {
  if (next !== null) return next;
  return state.status === 'authenticated' && state.company === null ? ONBOARDING_PATH : '/';
}

/**
 * `go(next)` after `sessionActions.signedIn()`: navigates on the next render, when the session read by that call is the one in view
 * (the state the calling handler closed over is the one from before the sign-in).
 */
export function useLanding(): (next: string | null) => void {
  const navigate = useNavigate();
  const state = useSessionState();
  const [pending, setPending] = useState<{ readonly next: string | null } | null>(null);
  useEffect(() => {
    if (pending === null || state.status === 'loading') return;
    setPending(null);
    void navigate({ href: landingPath(state, pending.next) });
  }, [pending, state, navigate]);
  return useCallback((next: string | null) => { setPending({ next }); }, []);
}
