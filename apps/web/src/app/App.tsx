import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from '@tanstack/react-router';
import { useEffect, useRef, type ReactNode } from 'react';
import { MAX_SUBSCRIBED_ENVS } from './api/contracts';
import { cancelOnCompanySwitch } from './api/company-switch';
import { isRetryable } from './api/errors';
import { isScopedKey, KEY_ROOT } from './api/keys';
import { setLinkState } from './api/link';
import { startRealtime, type ChannelLike, type RealtimeOptions } from './api/realtime';
import { CrashScreen } from '../features/states/ErrorScreen';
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
/** The `v1` is the message version (tabs of an older build ignore each other instead of misreading messages). */
export const SESSION_CHANNEL = 'dozor-session-v1';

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
  // between a sign-out and the next sign-in the state passes through `loading`, so `before` alone cannot tell
  const signedOut = useRef(false);
  const announced = useRef<string | null | undefined>(undefined);
  const channel = useRef<ChannelLike | null>(null);
  const userId = state.status === 'authenticated' ? state.snapshot.user.id : null;

  useEffect(() => {
    const before = previous.current;
    previous.current = state.status;
    if (state.status === 'authenticated') {
      // A session STARTS (sign-in) or the account changed: whatever was asked under the old one is not delivered any more, and nothing
      // of the old one stays in the cache (a late answer that was already dropped cannot write into it either).
      if (before !== 'authenticated' || lastUser.current !== userId) {
        api.resetSession();
        if (signedOut.current || (lastUser.current !== null && lastUser.current !== userId)) dropAccountData(queryClient);
        signedOut.current = false;
      }
      lastUser.current = userId;
    }
    if (state.status === 'signed-out' && before !== 'signed-out') {
      // The session ENDS: answers still on their way (a mutation of the old account) are dropped instead of written into the cache.
      api.endSession();
      dropAccountData(queryClient);
      lastUser.current = null;
      signedOut.current = true;
    }
    if (before !== state.status) void router.invalidate();
  }, [state.status, userId, api, queryClient, router]);

  // R3-1: the RIGHTS in a company changed (role or env scope) while its pages stay allowed: what the cache holds for it was fetched under
  // the old rights (data a limited member may not see, or fields only an admin got). The rights are remembered PER company, for every
  // company of the snapshot, not only the current one: a change that arrives while the user is in company B is still noticed, so on the
  // way back to A its pages are not fed from the cache of the old rights. Cache keys carry the company: ['dozor', companyId, ...].
  const snapshot = state.status === 'authenticated' ? state.snapshot : null;
  const lastRights = useRef<Map<string, string>>(new Map());
  // The environments of the previous snapshot as `[companyId, envId]` pairs: one that LEFT the snapshot (archived here, in another tab, or by a
  // load that superseded the one of refresh()) loses its cached queries, so a restore within the window (same id) never shows old data.
  const lastEnvironments = useRef<Array<readonly [string, string]>>([]);
  useEffect(() => {
    if (snapshot === null) return;
    const known = lastRights.current;
    // A company that is gone from the snapshot (removed, or the user was removed from it): its cache and its remembered rights go too,
    // so a later membership under the same id starts clean and the map does not grow.
    const present = new Set(snapshot.companies.map((c) => c.id));
    for (const id of [...known.keys()]) {
      if (present.has(id)) continue;
      known.delete(id);
      queryClient.removeQueries({ predicate: (query) => !isScopedKey(query.queryKey) || query.queryKey[1] === id });
    }
    const environments = snapshot.companies.flatMap((c) => c.environments.map((e) => [c.id, e.id] as const));
    for (const [companyId, envId] of lastEnvironments.current) {
      if (environments.some(([c, e]) => c === companyId && e === envId)) continue;
      // exactly this environment's keys: the company's 'all' keys and the other environments stay
      queryClient.removeQueries({ predicate: (query) => query.queryKey[0] === KEY_ROOT && query.queryKey[1] === companyId && query.queryKey[2] === envId });
    }
    lastEnvironments.current = environments;
    for (const c of snapshot.companies) {
      const rights = `${c.role}|${c.unrestrictedScope}`;
      const before = known.get(c.id);
      known.set(c.id, rights);
      // Fails closed: a key that queryKey() did not build cannot be attributed to a company, so it is dropped with every change.
      if (before !== undefined && before !== rights) {
        queryClient.removeQueries({ predicate: (query) => !isScopedKey(query.queryKey) || query.queryKey[1] === c.id });
      }
    }
  }, [snapshot, queryClient]);

  // Other tabs: tell them when this tab's account changes, and re-probe when they tell us.
  useEffect(() => {
    if (createChannel === undefined) return undefined;
    let c: ChannelLike;
    try {
      c = createChannel(SESSION_CHANNEL);
    } catch (error) {
      // No channel (blocked, unsupported) must not cost this tab its cache clearing on sign-out: the effect above keeps working.
      reportError(error);
      return undefined;
    }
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

  // Another company: its queries are cancelled before they can ask with the header of the new one (api/company-switch.ts).
  useEffect(() => cancelOnCompanySwitch(session, queryClient), [session, queryClient]);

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
  // survives the restarts of the connection (the environment list changed): the slow retry after refusals keeps growing
  const refusals = useRef({ count: 0 });
  const startedBefore = useRef(false);
  const state = useSessionState();
  const orgId = state.status === 'authenticated' ? (state.company?.id ?? null) : null;
  // EVERY environment of the company the user may see: the leader tab serves the other tabs, which may show another environment.
  const envKey = state.status === 'authenticated' ? (state.company?.environments.map((e) => e.id).join(',') ?? '') : '';
  useEffect(() => {
    if (config === null || orgId === null) return undefined;
    const all = envKey === '' ? [] : envKey.split(',');
    // Never cut silently: a company with more environments than one subscription may name is a fact somebody must hear about.
    if (all.length > MAX_SUBSCRIBED_ENVS) reportError(new RangeError(`${all.length} environments, a subscription may name ${MAX_SUBSCRIBED_ENVS}`));
    const envIds = all.slice(0, MAX_SUBSCRIBED_ENVS);
    const rt = startRealtime({
      ...config,
      queryClient,
      orgId,
      envIds,
      refusals: refusals.current,
      // the second start of the connection in this tab is a RETURN to a company (or a changed environment list): nothing was received meanwhile
      resyncWhenQueued: startedBefore.current,
      // The server refused the subscription (no access to the company or an environment any more): look at the session again.
      onRejected: () => { void session.load(); },
      onError: reportError,
      // the live favicon (shell/favicon.ts) reads it
      onLink: setLinkState,
    });
    startedBefore.current = true;
    return () => {
      rt.stop();
      setLinkState('unknown');
    };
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

/** The last resort under the branded 500 page: only if even the chunk of the error pages cannot be loaded. */
function AppCrashedPlain() {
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
            <Boundary fallback={<CrashScreen fallback={<AppCrashedPlain />} />}>
              <RouterProvider router={router} />
            </Boundary>
          </LocalizedApp>
        </AppServicesContext>
      </QueryClientProvider>
    </ThemeProvider>
  );
}
