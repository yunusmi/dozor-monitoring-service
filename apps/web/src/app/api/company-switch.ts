import type { QueryClient } from '@tanstack/react-query';
import type { SessionState, SessionStore } from '../session/store';
import { isScopedKey } from './keys';

function companyOf(state: SessionState): string | null {
  return state.status === 'authenticated' ? (state.company?.id ?? null) : null;
}

/**
 * The client sends `X-Dozor-Org` from the company the shell is on WHEN a request starts (boot.tsx, client.ts). A query of company A
 * that is retried or still waiting after the switch to B would ask with B's header and write B's answer under A's key. So the moment
 * the company changes (synchronously, before any re-render), every query of another company is cancelled: a running one is dropped,
 * a pending retry never runs, and its data stays as it was. A query whose key is not built by queryKey() is left alone (it cannot be
 * tied to a company, and cancelling a query of the current screen would leave it without data). Returns the unsubscribe.
 */
export function cancelOnCompanySwitch(session: Pick<SessionStore, 'getState' | 'subscribe'>, queryClient: QueryClient): () => void {
  let current = companyOf(session.getState());
  return session.subscribe(() => {
    const next = companyOf(session.getState());
    if (next === current) return;
    const before = current;
    current = next;
    if (before === null) return;
    void queryClient.cancelQueries({ predicate: (query) => isScopedKey(query.queryKey) && query.queryKey[1] !== next });
  });
}
