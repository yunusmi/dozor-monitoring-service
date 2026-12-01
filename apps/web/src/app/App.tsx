import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from '@tanstack/react-router';
import { useEffect, useRef, type ReactNode } from 'react';
import { isRetryable } from './api/errors';
import { startRealtime, type RealtimeOptions } from './api/realtime';
import type { TimeZonePolicy } from './i18n/format';
import { I18nProvider } from './i18n/I18nProvider';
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
      mutations: { retry: false },
    },
  });
}

export type RealtimeConfig = Omit<RealtimeOptions, 'queryClient' | 'orgId' | 'envIds'>;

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

/** Reactions to the session that must not depend on a screen being mounted. */
function SessionEffects({ queryClient, router }: { queryClient: QueryClient; router: AppRouter }) {
  const { api } = useServices();
  const state = useSessionState();
  const previous = useRef(state.status);
  useEffect(() => {
    const before = previous.current;
    previous.current = state.status;
    if (state.status === 'authenticated') api.resetSession();
    if (state.status === 'signed-out' && before !== 'signed-out') {
      // Another person may sign in on this browser: nothing of this account stays in the cache.
      queryClient.clear();
    }
    if (before !== state.status) void router.invalidate();
  }, [state.status, api, queryClient, router]);
  return null;
}

function RealtimeConnector({ queryClient, config }: { queryClient: QueryClient; config: RealtimeConfig | null }) {
  const state = useSessionState();
  const orgId = state.status === 'authenticated' ? (state.company?.id ?? null) : null;
  const envId = state.status === 'authenticated' ? (state.environment?.id ?? null) : null;
  useEffect(() => {
    if (config === null || orgId === null) return undefined;
    const rt = startRealtime({ ...config, queryClient, orgId, envIds: envId === null ? [] : [envId] });
    return () => { rt.stop(); };
  }, [config, queryClient, orgId, envId]);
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

export function App({ services, queryClient, router, realtime, timeZonePolicy, strictI18n }: AppProps) {
  return (
    <ThemeProvider>
      <QueryClientProvider client={queryClient}>
        <AppServicesContext value={services}>
          <LocalizedApp timeZonePolicy={timeZonePolicy} strictI18n={strictI18n}>
            <SessionEffects queryClient={queryClient} router={router} />
            <RealtimeConnector queryClient={queryClient} config={realtime} />
            <RouterProvider router={router} />
          </LocalizedApp>
        </AppServicesContext>
      </QueryClientProvider>
    </ThemeProvider>
  );
}
