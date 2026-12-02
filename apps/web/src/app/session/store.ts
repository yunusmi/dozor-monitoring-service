import { isAbort, isApiError } from '../api/errors';
import { reportError } from '../report';
import type { SessionBootstrap, SessionCompany, SessionEnvironment, SessionSnapshot } from './types';

export type SessionState =
  | { readonly status: 'loading' }
  | { readonly status: 'signed-out' }
  | { readonly status: 'error'; readonly error: unknown }
  | { readonly status: 'authenticated'; readonly snapshot: SessionSnapshot; readonly company: SessionCompany | null; readonly environment: SessionEnvironment | null };

export const SCOPE_STORAGE_KEY = 'dozor.scope';

/** Merely touching `localStorage` throws a SecurityError when site data is blocked; that must not end the app before it starts. */
export function safeLocalStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

interface StoredScope {
  companyId: string;
  envId: string | null;
}

function readScope(storage: Storage | null): StoredScope | null {
  try {
    const raw = storage?.getItem(SCOPE_STORAGE_KEY);
    if (raw === null || raw === undefined) return null;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || !('companyId' in parsed) || !('envId' in parsed)) return null;
    const { companyId, envId } = parsed;
    if (typeof companyId !== 'string' || (envId !== null && typeof envId !== 'string')) return null;
    return { companyId, envId };
  } catch {
    return null;
  }
}

/** The stored choice if it still exists, else the first company and its `production` (or first) environment. */
export function pickScope(snapshot: SessionSnapshot, stored: StoredScope | null): { company: SessionCompany; environment: SessionEnvironment | null } | null {
  const company = snapshot.companies.find((c) => c.id === stored?.companyId) ?? snapshot.companies[0];
  if (company === undefined) return null;
  const environment =
    company.environments.find((e) => e.id === stored?.envId) ??
    company.environments.find((e) => e.key === 'production') ??
    company.environments[0] ??
    null;
  return { company, environment };
}

/** Session and current company/environment. A small external store (useSyncExternalStore) that the router guards can also read. */
export class SessionStore {
  private state: SessionState = { status: 'loading' };
  private snapshot: SessionSnapshot | null = null;
  private readonly listeners = new Set<() => void>();
  private generation = 0;
  private controller: AbortController | null = null;
  private waiters: Array<() => void> = [];
  /** When the last bootstrap succeeded (ms); the focus re-probe uses it. */
  lastLoadedAt = 0;

  constructor(
    private readonly bootstrap: SessionBootstrap,
    private readonly storage: Storage | null = safeLocalStorage(),
  ) {}

  getState = (): SessionState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  /** Resolves when the state is not `loading` any more. */
  ready(): Promise<SessionState> {
    if (this.state.status !== 'loading') return Promise.resolve(this.state);
    return new Promise((resolve) => {
      this.waiters.push(() => { resolve(this.state); });
    });
  }

  /** (Re)loads the bootstrap. The result of a superseded load is dropped, so a slow old answer cannot overwrite a newer one. */
  async load(): Promise<void> {
    this.controller?.abort();
    const controller = new AbortController();
    this.controller = controller;
    const generation = (this.generation += 1);
    if (this.state.status !== 'authenticated') this.set({ status: 'loading' });
    try {
      const snapshot = await this.bootstrap.load(controller.signal);
      if (generation !== this.generation) return;
      this.snapshot = snapshot;
      this.lastLoadedAt = Date.now();
      // The choice of THIS tab stays: the stored scope is shared by every tab of the browser, so it is read only when there is no
      // choice yet (the first load); a later probe must never move this tab to the company or environment another tab picked.
      this.applySnapshot(this.currentScope() ?? readScope(this.storage));
    } catch (error) {
      if (generation !== this.generation || isAbort(error) || controller.signal.aborted) return;
      if (isApiError(error, 'unauthenticated')) {
        this.snapshot = null;
        this.set({ status: 'signed-out' });
      } else if (this.state.status === 'authenticated') {
        // A background probe that FAILED (network, 5xx, a laptop waking up) says nothing about the session: the panel, its page and
        // its unsaved input stay; the failure is reported and the next probe tries again.
        reportError(error);
      } else {
        this.snapshot = null;
        this.set({ status: 'error', error });
      }
    }
  }

  /** The API said 401: the session is gone. Idempotent. */
  markSignedOut(): void {
    this.generation += 1;
    this.controller?.abort();
    this.snapshot = null;
    if (this.state.status !== 'signed-out') this.set({ status: 'signed-out' });
  }

  select(companyId: string, envId: string | null): void {
    if (this.snapshot === null) return;
    this.applySnapshot({ companyId, envId });
    try {
      this.storage?.setItem(SCOPE_STORAGE_KEY, JSON.stringify({ companyId, envId }));
    } catch {
      // storage is blocked: the choice lasts until reload
    }
  }

  /** The company and environment this tab is on, while it is signed in. */
  private currentScope(): StoredScope | null {
    const state = this.state;
    if (state.status !== 'authenticated' || state.company === null) return null;
    return { companyId: state.company.id, envId: state.environment?.id ?? null };
  }

  private applySnapshot(stored: StoredScope | null): void {
    const snapshot = this.snapshot;
    if (snapshot === null) return;
    const scope = pickScope(snapshot, stored);
    // A user without a company (just signed up): only `signed-in` routes are open, role-based ones are denied.
    this.set({ status: 'authenticated', snapshot, company: scope?.company ?? null, environment: scope?.environment ?? null });
  }

  private set(next: SessionState): void {
    this.state = next;
    for (const listener of [...this.listeners]) listener();
    if (next.status !== 'loading') {
      const waiters = this.waiters;
      this.waiters = [];
      for (const w of waiters) w();
    }
  }
}
