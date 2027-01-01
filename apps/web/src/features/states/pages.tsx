import { useRouterState } from '@tanstack/react-router';
import { useCallback, useRef } from 'react';
import { ApiError } from '../../app/api/errors';
import { safeNextPath } from '../../app/router/guards';
import { useServices } from '../../app/services';
import { ErrorScreen } from './ErrorScreen';

// Pages of X8 reachable by address: a deploy-time redirect to /down-for-maintenance, an offline reload, a gateway error page.
// Not /maintenance: that address belongs to X4 (the customer's scheduled maintenance windows, features/maintenance), T-336.
// They live in the bare layout and need no session, so they work exactly when the panel cannot load its data. `?next=` is where the
// page returns when Dozor answers again (checked like the return address of the sign-in); maintenance reads its planned end from
// `?until=` (an ISO time).

/** Is Dozor answering? One bootstrap read: an answer of the API (even "not signed in") means yes; 5xx, 429 or no answer means no. */
function useProbe(): () => void {
  const { bootstrap } = useServices();
  const search = useRouterState({ select: (s) => s.location.searchStr });
  const running = useRef<AbortController | null>(null);
  return useCallback(() => {
    if (running.current !== null) return;
    const controller = new AbortController();
    running.current = controller;
    const back = (): void => {
      const next = safeNextPath(new URLSearchParams(search).get('next'));
      // a full load: the panel starts again with the session and the code of the version that answers now
      window.location.assign(next ?? '/');
    };
    bootstrap
      .load(controller.signal)
      .then(back, (error: unknown) => {
        if (error instanceof ApiError && error.status < 500 && error.status !== 429) back();
      })
      .finally(() => { running.current = null; });
  }, [bootstrap, search]);
}

function readUntil(search: string): Date | null {
  const raw = new URLSearchParams(search).get('until');
  if (raw === null || raw.length > 64) return null;
  const at = new Date(raw);
  return Number.isNaN(at.getTime()) ? null : at;
}

export function OfflinePage() {
  const probe = useProbe();
  return <ErrorScreen kind="offline" placement="screen" onRetry={probe} />;
}

export function MaintenancePage() {
  const probe = useProbe();
  const search = useRouterState({ select: (s) => s.location.searchStr });
  return <ErrorScreen kind="maintenance" placement="screen" until={readUntil(search)} onRetry={probe} />;
}

/** The gateway's page for 502, 503 and 504: "Dozor сейчас не отвечает", which checks by itself. */
export function ServerErrorPage() {
  const probe = useProbe();
  return <ErrorScreen kind="unavailable" placement="screen" onRetry={probe} />;
}
