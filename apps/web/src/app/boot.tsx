import type { QueryClient } from '@tanstack/react-query';
import type { RouterHistory } from '@tanstack/react-router';
import type { ReactElement } from 'react';
import { App, createQueryClient, type RealtimeConfig } from './App';
import { ApiClient } from './api/client';
import type { CsrfStrategy } from './api/csrf';
import { browserChannel, browserLocks, browserVisibility, type ChannelLike } from './api/realtime';
import { browserSocket } from './api/socket';
import { appMessages } from './i18n/app-messages';
import type { TimeZonePolicy } from './i18n/format';
import { loadFeatures, type FeatureRegistry, type ModuleLoaders } from './features/registry';
import { buildRouter, type AppRouter } from './router/buildRouter';
import type { AppServices } from './services';
import { createHttpBootstrap } from './session/http-bootstrap';
import { SecondFactorNotice, secondFactorTarget } from './session/second-factor';
import { SessionStore } from './session/store';
import type { SessionBootstrap } from './session/types';

export interface BootOptions {
  loaders: ModuleLoaders;
  /** Demo features: they give way to every real feature on a conflict instead of failing the registry (see Candidate.optional). */
  optionalLoaders?: ModuleLoaders;
  /** dev and tests: a broken feature or a missing translation throws. production: the feature is left out and reported. */
  strict: boolean;
  /** `/api/v1` */
  apiBase: string;
  csrf: CsrfStrategy;
  timeZonePolicy: TimeZonePolicy;
  /** The companies of the user: `/me/orgs` of the API (T-374, see http-bootstrap.ts); ignored when `bootstrap` is given. */
  companiesPath: string;
  /** Replaces the HTTP bootstrap (tests, previews while the API does not exist). */
  bootstrap?: SessionBootstrap;
  /** Absolute ws(s) URL, or null for no live updates. */
  wsUrl: string | null;
  history?: RouterHistory;
  /** Tests: replaces the network. */
  fetch?: typeof fetch;
  /** Tests: replaces BroadcastChannel (cross-tab session messages and live updates). Default: the browser's. */
  createChannel?: ((name: string) => ChannelLike) | undefined;
  /** Tests: replaces the browser parts of the live connection (socket, locks, visibility); `wsUrl` must be set. */
  realtime?: Partial<RealtimeConfig>;
  loadTimeoutMs?: number;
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
  const registry = await loadFeatures(options.loaders, { strict: options.strict, appBundle: appMessages, ...(options.loadTimeoutMs === undefined ? {} : { loadTimeoutMs: options.loadTimeoutMs }), ...(options.optionalLoaders === undefined ? {} : { optionalLoaders: options.optionalLoaders }) });
  const queryClient = createQueryClient();

  let session: SessionStore | null = null;
  // Set once the router exists: a refused company call before that only raises the notice.
  let appRouter: AppRouter | null = null;
  const secondFactor = new SecondFactorNotice();
  const api = new ApiClient({
    baseUrl: options.apiBase,
    csrf: options.csrf,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    onUnauthenticated: () => { session?.markSignedOut(); },
    // T-382: a company requires 2FA the person has not switched on: to the setup with a notice, the session kept.
    onSecondFactorRequired: () => {
      secondFactor.raise();
      const target = appRouter === null ? null : secondFactorTarget(appRouter.state.location.pathname);
      if (appRouter !== null && target !== null) void appRouter.navigate({ to: target });
    },
    // X-Dozor-Org on company paths without {org} (Q-46): the company the shell is on, none before the session knows one. Screens get a
    // client bound to the company they render (useApi, ApiClient.forCompany), which also stops asking once the shell has moved on.
    company: () => {
      const state = session?.getState();
      return state?.status === 'authenticated' ? (state.company?.id ?? null) : null;
    },
  });
  const bootstrap = options.bootstrap ?? createHttpBootstrap({ client: api, companiesPath: options.companiesPath });
  session = new SessionStore(bootstrap);
  const createChannel = 'createChannel' in options ? options.createChannel : browserChannel();
  const services: AppServices = { api, session, bootstrap, registry, createChannel, secondFactor };
  const router = buildRouter({ services, ...(options.history ? { history: options.history } : {}), ...(options.loginPath !== undefined ? { loginPath: options.loginPath } : {}) });
  appRouter = router;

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
          ...options.realtime,
        };

  void session.load();
  const element = (
    <App services={services} queryClient={queryClient} router={router} realtime={realtime} timeZonePolicy={options.timeZonePolicy} strictI18n={options.strict} />
  );
  return { element, services, queryClient, router, registry };
}
