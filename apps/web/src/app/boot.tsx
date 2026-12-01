import type { QueryClient } from '@tanstack/react-query';
import type { RouterHistory } from '@tanstack/react-router';
import type { ReactElement } from 'react';
import { App, createQueryClient, type RealtimeConfig } from './App';
import { ApiClient } from './api/client';
import type { CsrfStrategy } from './api/csrf';
import { browserChannel, browserLocks, browserVisibility } from './api/realtime';
import { browserSocket } from './api/socket';
import { appMessages } from './i18n/app-messages';
import type { TimeZonePolicy } from './i18n/format';
import { loadFeatures, type FeatureRegistry, type ModuleLoaders } from './features/registry';
import { buildRouter, type AppRouter } from './router/buildRouter';
import type { AppServices } from './services';
import { createHttpBootstrap } from './session/http-bootstrap';
import { SessionStore } from './session/store';
import type { SessionBootstrap } from './session/types';

export interface BootOptions {
  loaders: ModuleLoaders;
  /** dev and tests: a broken feature or a missing translation throws. production: the feature is left out and reported. */
  strict: boolean;
  /** `/api/v1` */
  apiBase: string;
  csrf: CsrfStrategy;
  timeZonePolicy: TimeZonePolicy;
  /** Paths and the real API are an open question (see http-bootstrap.ts); ignored when `bootstrap` is given. */
  companiesPath: string;
  /** Replaces the HTTP bootstrap (tests, previews while the API does not exist). */
  bootstrap?: SessionBootstrap;
  /** Absolute ws(s) URL, or null for no live updates. */
  wsUrl: string | null;
  history?: RouterHistory;
  loginPath?: string | null;
}

export interface BootResult {
  readonly element: ReactElement;
  readonly services: AppServices;
  readonly queryClient: QueryClient;
  readonly router: AppRouter;
  readonly registry: FeatureRegistry;
}

/** Wires the long-lived objects together and starts the session bootstrap. Everything is injected, so tests build the same app. */
export async function createApp(options: BootOptions): Promise<BootResult> {
  const registry = await loadFeatures(options.loaders, { strict: options.strict, appBundle: appMessages });
  const queryClient = createQueryClient();

  let session: SessionStore | null = null;
  const api = new ApiClient({
    baseUrl: options.apiBase,
    csrf: options.csrf,
    onUnauthenticated: () => { session?.markSignedOut(); },
  });
  const bootstrap = options.bootstrap ?? createHttpBootstrap({ client: api, companiesPath: options.companiesPath });
  session = new SessionStore(bootstrap);
  const services: AppServices = { api, session, bootstrap, registry };
  const router = buildRouter({ services, ...(options.history ? { history: options.history } : {}), ...(options.loginPath !== undefined ? { loginPath: options.loginPath } : {}) });

  const wsUrl = options.wsUrl;
  const realtime: RealtimeConfig | null =
    wsUrl === null
      ? null
      : {
          url: wsUrl,
          createSocket: browserSocket,
          locks: browserLocks(),
          createChannel: browserChannel(),
          visibility: browserVisibility(),
          onUnauthenticated: () => { session.markSignedOut(); },
        };

  void session.load();
  const element = (
    <App services={services} queryClient={queryClient} router={router} realtime={realtime} timeZonePolicy={options.timeZonePolicy} strictI18n={options.strict} />
  );
  return { element, services, queryClient, router, registry };
}
