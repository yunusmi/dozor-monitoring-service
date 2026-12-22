import { createContext, useContext, useSyncExternalStore } from 'react';
import type { ApiClient } from './api/client';
import type { ChannelLike } from './api/realtime';
import type { FeatureRegistry } from './features/registry';
import type { SessionBootstrap } from './session/types';
import type { SecondFactorNotice } from './session/second-factor';
import type { SessionState, SessionStore } from './session/store';

/** Long-lived objects of the app, created once in main.tsx (or by a test) and handed down by context. */
export interface AppServices {
  readonly api: ApiClient;
  readonly session: SessionStore;
  readonly bootstrap: SessionBootstrap;
  readonly registry: FeatureRegistry;
  /** T-382: a company refused the person for a missing second factor (session/second-factor.ts). */
  readonly secondFactor: SecondFactorNotice;
  /** Cross-tab messages about the session (sign-in, sign-out, another account); absent where BroadcastChannel is. */
  readonly createChannel?: ((name: string) => ChannelLike) | undefined;
}

export const AppServicesContext = createContext<AppServices | null>(null);

export function useServices(): AppServices {
  const value = useContext(AppServicesContext);
  if (value === null) throw new Error('missing <AppServicesContext>');
  return value;
}

function companyOf(state: SessionState): string | null {
  return state.status === 'authenticated' ? (state.company?.id ?? null) : null;
}

/**
 * The client of the screen: bound to the company this render shows (ApiClient.forCompany), the company of its query keys. A request
 * that a query of this screen fires after the shell has moved to another company (before the re-render) is not sent; it never asks
 * with the new company's header for a key of the old one. Re-renders only when the company changes, not on every session change.
 */
export function useApi(): ApiClient {
  const { api, session } = useServices();
  const read = () => companyOf(session.getState());
  const company = useSyncExternalStore(session.subscribe, read, read);
  return api.forCompany(company);
}

export function useRegistry(): FeatureRegistry {
  return useServices().registry;
}

export function useSessionState(): SessionState {
  const { session } = useServices();
  return useSyncExternalStore(session.subscribe, session.getState, session.getState);
}

/** The signed-in state; throws outside a signed-in route (the router guards make that impossible for shell routes). */
export function useSession(): Extract<SessionState, { status: 'authenticated' }> {
  const state = useSessionState();
  if (state.status !== 'authenticated') throw new Error('useSession outside a signed-in route');
  return state;
}
