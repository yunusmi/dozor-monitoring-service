import { useQueryClient } from '@tanstack/react-query';
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import type { AdminApi } from '../api/types';

export type SignOutReason = 'rejected' | null;

export interface Session {
  readonly api: AdminApi;
  /** In memory only; null when signed out. */
  readonly credential: string | null;
  /** Why the last session ended: the server did not accept the key. */
  readonly notice: SignOutReason;
  readonly signIn: (credential: string) => void;
  readonly signOut: (reason?: SignOutReason) => void;
}

const SessionContext = createContext<Session | null>(null);

export function SessionProvider({ api, children }: { api: AdminApi; children: ReactNode }) {
  const queryClient = useQueryClient();
  const [credential, setCredential] = useState<string | null>(null);
  const [notice, setNotice] = useState<SignOutReason>(null);

  const signIn = useCallback((next: string) => {
    setNotice(null);
    setCredential(next);
  }, []);
  const signOut = useCallback(
    (reason: SignOutReason = null) => {
      setCredential(null);
      setNotice(reason);
      // Nothing of the operator's session stays in the cache.
      void queryClient.cancelQueries();
      queryClient.clear();
    },
    [queryClient],
  );

  const value = useMemo<Session>(() => ({ api, credential, notice, signIn, signOut }), [api, credential, notice, signIn, signOut]);
  return <SessionContext value={value}>{children}</SessionContext>;
}

export function useSession(): Session {
  const value = useContext(SessionContext);
  if (value === null) throw new Error('useSession needs <SessionProvider>');
  return value;
}
