import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from '@tanstack/react-router';
import { useEffect, useRef, type ReactNode } from 'react';
import { isRetryable } from './api/errors';
import { startRealtime, type ChannelLike, type RealtimeOptions } from './api/realtime';
import { Boundary } from './Boundary';
import { appMessages } from './i18n/app-messages';
import type { TimeZonePolicy } from './i18n/format';
import { I18nProvider } from './i18n/I18nProvider';
import { reportError } from './report';
import type { AppRouter } from './router/buildRouter';
import { AppServicesContext, useServices, useSessionState, type AppServices } from './services';
import { ThemeProvider } from './theme/ThemeProvider';

export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 30_000,
        // 4xx answers do not get better by repeating; transient failures (network, timeout, 5xx, 429) are retried twice.
        retry: (count, error) => count < 2 && isRetryable(error),
      },
      // A mutation pressed offline must FAIL, not wait in a queue and fire an hour later when the network returns.
      mutations: { retry: false, networkMode: 'always' },
    },
  });
}

/** The WebSocket contract allows at most this many environments in one subscription. */
const MAX_SUBSCRIBED_ENVS = 100;

export type RealtimeConfig = Omit<RealtimeOptions, 'queryClient' | 'orgId' | 'envIds' | 'onRejected' | 'onError'>;

export interface AppProps {
  services: AppServices;
  queryClient: QueryClient;
  router: AppRouter;
  /** WebSocket settings; null: no live updates (tests, previews). */
  realtime: RealtimeConfig | null;
  timeZonePolicy: TimeZonePolicy;
  /** A missing translation throws (dev, tests) instead of showing the key. */
  strictI18n: boolean;
}

/** How long the session may go without a check before a return to the tab re-probes it (another tab may have changed the account). */
export const REPROBE_AFTER_MS = 30_000;

interface SessionMessage {
  kind: 'session';
  userId: string | null;
}

function isSessionMessage(value: unknown): value is SessionMessage {
  if (typeof value !== 'object' || value === null || !('kind' in value) || !('userId' in value)) return false;
  return value.kind === 'session' && (value.userId === null || typeof value.userId === 'string');
}

function dropAccountData(queryClient: QueryClient): void {
  queryClient.clear();
  queryClient.getMutationCache().clear();
}

/** Reactions to the session that must not depend on a screen being mounted. */
function SessionEffects({ queryClient, router }: { queryClient: QueryClient; router: AppRouter }) {
  const { api, session, createChannel } = useServices();
  const state = useSessionState();
  const previous = useRef(state.status);
  const lastUser = useRef<string | null>(null);
  const announced = useRef<string | null | undefined>(undefined);
  const channel = useRef<ChannelLike | null>(null);
  const userId = state.status === 'authenticated' ? state.snapshot.user.id : null;

  useEffect(() => {
    const before = previous.current;
    previous.current = state.status;
    if (state.status === 'authenticated') {
      api.resetSession();
      // Another person on the same browser (the account changed under us without a sign-out in between): nothing of the old one stays.
      if (lastUser.current !== null && lastUser.current !== userId) dropAccountData(queryClient);
      lastUser.current = userId;
    }
    if (state.status === 'signed-out' && before !== 'signed-out') {
      dropAccountData(queryClient);
      lastUser.current = null;
    }
    if (before !== state.status) void router.invalidate();
  }, [state.status, userId, api, queryClient, router]);

  // Other tabs: tell them when this tab's account changes, and re-probe when they tell us.
  useEffect(() => {
    if (createChannel === undefined) return undefined;
    const c = createChannel('dozor-session');
    channel.current = c;
    c.onmessage = (event) => {
      if (isSessionMessage(event.data) && event.data.userId !== announced.current) void session.load();
    };
    return () => {
      c.close();
      channel.current = null;
    };
  }, [createChannel, session]);
  useEffect(() => {
    if (state.status === 'loading' || state.status === 'error') return;
    if (announced.current === userId) return;
    announced.current = userId;
    const message: SessionMessage = { kind: 'session', userId };
    channel.current?.postMessage(message);
  }, [state.status, userId]);

  // Coming back to the tab after a while: the cookie may belong to somebody else by now, or be gone.
  useEffect(() => {
    const probe = (): void => {
      if (document.visibilityState === 'hidden' || session.getState().status !== 'authenticated') return;
      if (Date.now() - session.lastLoadedAt >= REPROBE_AFTER_MS) void session.load();
    };
    document.addEventListener('visibilitychange', probe);
    window.addEventListener('focus', probe);
    return () => {
      document.removeEventListener('visibilitychange', probe);
      window.removeEventListener('focus', probe);
    };
  }, [session]);
  return null;
}

function RealtimeConnector({ queryClient, config }: { queryClient: QueryClient; config: RealtimeConfig | null }) {
  const { session } = useServices();
  const state = useSessionState();
  const orgId = state.status === 'authenticated' ? (state.company?.id ?? null) : null;
  // EVERY environment of the company the user may see: the leader tab serves the other tabs, which may show another environment.
  const envKey = state.status === 'authenticated' ? (state.company?.environments.map((e) => e.id).join(',') ?? '') : '';
  useEffect(() => {
    if (config === null || orgId === null) return undefined;
    const envIds = envKey === '' ? [] : envKey.split(',').slice(0, MAX_SUBSCRIBED_ENVS);
    const rt = startRealtime({
      ...config,
      queryClient,
      orgId,
      envIds,
      // The server refused the subscription (no access to the company or an environment any more): look at the session again.
      onRejected: () => { void session.load(); },
      onError: reportError,
    });
    return () => { rt.stop(); };
  }, [config, queryClient, orgId, envKey, session]);
  return null;
}

function LocalizedApp({ children, timeZonePolicy, strictI18n }: { children: ReactNode; timeZonePolicy: TimeZonePolicy; strictI18n: boolean }) {
  const state = useSessionState();
  const auth = state.status === 'authenticated' ? state : null;
  return (
    <I18nProvider
      profileLocale={auth?.snapshot.user.locale}
      profileTimeZone={auth?.snapshot.user.timezone}
      companyTimeZone={auth?.company?.timezone}
      timeZonePolicy={timeZonePolicy}
      strict={strictI18n}
    >
      {children}
    </I18nProvider>
  );
}

function AppCrashed() {
  const t = appMessages.useT();
  return (
    <main className="app-bare">
      <h1>{t('errorTitle')}</h1>
      <p>{t('errorText')}</p>
      <button type="button" onClick={() => { window.location.reload(); }}>{t('retry')}</button>
    </main>
  );
}

export function App({ services, queryClient, router, realtime, timeZonePolicy, strictI18n }: AppProps) {
  return (
    <ThemeProvider>
      <QueryClientProvider client={queryClient}>
        <AppServicesContext value={services}>
          <LocalizedApp timeZonePolicy={timeZonePolicy} strictI18n={strictI18n}>
            <Boundary fallback={null}>
              <SessionEffects queryClient={queryClient} router={router} />
            </Boundary>
            <Boundary fallback={null}>
              <RealtimeConnector queryClient={queryClient} config={realtime} />
            </Boundary>
            <Boundary fallback={<AppCrashed />}>
              <RouterProvider router={router} />
            </Boundary>
          </LocalizedApp>
        </AppServicesContext>
      </QueryClientProvider>
    </ThemeProvider>
  );
}
