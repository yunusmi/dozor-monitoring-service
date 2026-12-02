import { createContext, useContext, useSyncExternalStore } from 'react';
import type { ApiClient } from './api/client';
import type { ChannelLike } from './api/realtime';
import type { FeatureRegistry } from './features/registry';
import type { SessionBootstrap } from './session/types';
import type { SessionState, SessionStore } from './session/store';

/** Long-lived objects of the app, created once in main.tsx (or by a test) and handed down by context. */
export interface AppServices {
  readonly api: ApiClient;
  readonly session: SessionStore;
  readonly bootstrap: SessionBootstrap;
  readonly registry: FeatureRegistry;
  /** Cross-tab messages about the session (sign-in, sign-out, another account); absent where BroadcastChannel is. */
  readonly createChannel?: ((name: string) => ChannelLike) | undefined;
}

export const AppServicesContext = createContext<AppServices | null>(null);

export function useServices(): AppServices {
  const value = useContext(AppServicesContext);
  if (value === null) throw new Error('missing <AppServicesContext>');
  return value;
}

export function useApi(): ApiClient {
  return useServices().api;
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
