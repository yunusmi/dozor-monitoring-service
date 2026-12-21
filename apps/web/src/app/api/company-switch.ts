import type { QueryClient } from '@tanstack/react-query';
import type { SessionState, SessionStore } from '../session/store';
import { isScopedKey } from './keys';

function companyOf(state: SessionState): string | null {
  return state.status === 'authenticated' ? (state.company?.id ?? null) : null;
}

/**
 * The second line of defence of a company switch (the first: useApi binds the client of a screen to its company, so a request of the
 * company left behind is never sent with the new company's header; client.ts forCompany). The moment the company changes
 * (synchronously, before any re-render), every query of another company is cancelled: a running one is dropped, a pending retry never
 * runs, and its data stays as it was. A query whose key is not built by queryKey() is left alone (it cannot be tied to a company, and
 * cancelling a query of the current screen would leave it without data). Returns the unsubscribe.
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
