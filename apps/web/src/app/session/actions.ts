import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';
import { useServices } from '../services';

export interface SessionActions {
  /**
   * Call after a successful sign-in (or sign-up, invitation accepted, MFA completed): the server has set the cookie, and the panel
   * must learn about it. Loads the session; guards, shell and live updates follow by themselves. Resolves when the load is done.
   */
  signedIn(): Promise<void>;
  /** Call after the sign-out request succeeded (or failed with 401): drops the session, the cache and the live connection, in every tab. */
  signedOut(): void;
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
  return useMemo(() => ({ signedIn, signedOut }), [signedIn, signedOut]);
}
