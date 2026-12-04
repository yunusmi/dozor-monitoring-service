import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';
import { KEY_ROOT } from '../api/keys';
import { useServices } from '../services';
import type { SessionSnapshot } from './types';

export interface SessionActions {
  /**
   * Call after a successful sign-in (or sign-up, invitation accepted, MFA completed): the server has set the cookie, and the panel
   * must learn about it. Loads the session; guards, shell and live updates follow by themselves. Resolves when the load is done.
   */
  signedIn(): Promise<void>;
  /** Call after the sign-out request succeeded (or failed with 401): drops the session, the cache and the live connection, in every tab. */
  signedOut(): void;
  /**
   * Call after the company's environments or the member's own scope changed (an environment created, copied, renamed, deleted or
   * restored): reloads the session, so the switcher and `useSession()` show the new list. This tab keeps its company and environment;
   * when its environment is gone the session falls back to another one and the cached queries of every environment that is gone are
   * removed. Never throws: a failed reload leaves the session as it was (the failure is reported, the next probe tries again).
   */
  refresh(): Promise<void>;
}

/** The ids of the environments of every company of a snapshot, as `companyId/envId` pairs. */
function environmentPairs(snapshot: SessionSnapshot | null): Array<readonly [string, string]> {
  return (snapshot?.companies ?? []).flatMap((c) => c.environments.map((e) => [c.id, e.id] as const));
}

/** The supported way for a feature (the sign-in page, the profile menu) to change the session state. */
export function useSessionActions(): SessionActions {
  const { api, session } = useServices();
  const queryClient = useQueryClient();
  const signedIn = useCallback(async () => {
    api.resetSession();
    await session.load();
  }, [api, session]);
  const signedOut = useCallback(() => {
    // Nothing of this account may stay behind: cache, pending mutations, and (through the state) the socket.
    api.endSession();
    queryClient.clear();
    queryClient.getMutationCache().clear();
    session.markSignedOut();
  }, [api, queryClient, session]);
  const refresh = useCallback(async () => {
    const before = session.getState();
    const known = before.status === 'authenticated' ? environmentPairs(before.snapshot) : [];
    await session.load();
    const after = session.getState();
    // Only a successful reload tells which environments are gone; a failed one left the old snapshot, so nothing differs.
    if (after.status !== 'authenticated') return;
    const alive = new Set(environmentPairs(after.snapshot).map(([c, e]) => `${c}/${e}`));
    for (const [companyId, envId] of known) {
      if (alive.has(`${companyId}/${envId}`)) continue;
      queryClient.removeQueries({ predicate: (q) => q.queryKey[0] === KEY_ROOT && q.queryKey[1] === companyId && q.queryKey[2] === envId });
    }
  }, [queryClient, session]);
  return useMemo(() => ({ signedIn, signedOut, refresh }), [signedIn, signedOut, refresh]);
}
