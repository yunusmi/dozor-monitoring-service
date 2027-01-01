import {
  Outlet,
  createRootRouteWithContext,
  createRoute,
  createRouter,
  lazyRouteComponent,
  notFound,
  rootRouteId,
  type AnyRoute,
  type RouterHistory,
} from '@tanstack/react-router';
import { forgetFailedChecks } from '../../features/states/failedChecks';
import { guardImport, hasUnsavedForm } from '../../features/states/update';
import { appMessages } from '../i18n/app-messages';
import type { AppServices } from '../services';
import { BareLayout, Shell } from '../shell/Shell';
import { ONBOARDING_PATH, requireAccess, requireSession } from './guards';
import { ErrorPage, NotFoundPage, NotFoundScreen, PendingPage } from './pages';
import { RouteEffects, SkipLink } from './RouteEffects';
import './title';

/** The id of the catch-all route inside the shell (path `$` under the layout `shell`). */
const UNKNOWN_ROUTE_ID = '/shell/$';

export interface RouterContext {
  readonly services: AppServices;
}

export interface BuildRouterOptions {
  services: AppServices;
  history?: RouterHistory;
  /** Path of the sign-in route; found among the public routes unless given. */
  loginPath?: string | null;
}

function Root() {
  return (
    <>
      <SkipLink />
      <RouteEffects />
      <Outlet />
    </>
  );
}

/**
 * Code-based routes from the registry: a shell layout (session required) and a bare layout (public screens), under one root.
 * Every feature route keeps its own guard; unknown paths end in the not-found boundary, failing screens in the error boundary.
 */
export function buildRouter({ services, history, loginPath }: BuildRouterOptions) {
  const { registry } = services;
  const login = loginPath === undefined ? (registry.routes.find((r) => r.access.kind === 'public' && r.path === '/login')?.path ?? null) : loginPath;
  const onboarding = registry.routes.find((r) => r.path === ONBOARDING_PATH && r.access.kind === 'signed-in')?.path ?? null;

  const root = createRootRouteWithContext<RouterContext>()({
    component: Root,
    notFoundComponent: () => <main id="main" tabIndex={-1} className="app-bare"><NotFoundScreen /></main>,
    errorComponent: ({ error, reset }) => <main id="main" tabIndex={-1} className="app-bare"><ErrorPage error={error} reset={reset} placement="screen" /></main>,
  });

  const shell = createRoute({
    getParentRoute: () => root,
    id: 'shell',
    beforeLoad: async ({ location, matches }) => {
      // An unknown address is a 404 for a guest too (ERRORS.md): signing in would not fix it, so it is not sent to the sign-in form but
      // gets the not-found page on the whole window. A signed-in member gets it inside the shell (the menu stays).
      if (matches.some((m) => m.routeId === UNKNOWN_ROUTE_ID)) {
        const state = await services.session.ready();
        // eslint-disable-next-line @typescript-eslint/only-throw-error -- notFound() is thrown by design of the router
        if (state.status !== 'authenticated') throw notFound({ routeId: rootRouteId });
      }
      await requireSession(services, location, { loginPath: login, onboardingPath: onboarding });
    },
    component: Shell,
    notFoundComponent: NotFoundPage,
    // The session gate failed (no session, bootstrap error): there is no shell to show around the message.
    errorComponent: ({ error, reset }) => <main id="main" tabIndex={-1} className="app-bare"><ErrorPage error={error} reset={reset} placement="screen" /></main>,
  });
  // Unknown paths end here, INSIDE the shell (the sidebar stays), not in the bare root.
  const unknown = createRoute({
    getParentRoute: () => shell,
    path: '$',
    // the tab title of the reason comes from the page itself (features/states/errorTitle.ts); this one is the fallback of the app
    staticData: { title: appMessages.ref('notFoundTitle') },
    component: NotFoundPage,
  });
  const bare = createRoute({ getParentRoute: () => root, id: 'bare', component: BareLayout, notFoundComponent: NotFoundPage });

  const children = (layout: 'shell' | 'bare'): AnyRoute[] =>
    registry.routes
      .filter((r) => r.layout === layout)
      .map((r) =>
        createRoute({
          getParentRoute: () => (layout === 'shell' ? shell : bare),
          path: r.path,
          staticData: { title: r.title },
          beforeLoad: ({ location }) => requireAccess(services, r.access, location, { loginPath: login, onboardingPath: onboarding }),
          // a chunk of an older release that is gone: one reload, then the update page (features/states/update.ts)
          component: lazyRouteComponent(guardImport(r.component, () => hasUnsavedForm(router.history))),
        }),
      );

  const tree = root.addChildren([shell.addChildren([...children('shell'), unknown]), bare.addChildren(children('bare'))]);

  // read later (at import time of a screen) by the import guard of the routes above
  const router = createRouter({
    routeTree: tree,
    context: { services },
    ...(history ? { history } : {}),
    defaultPreload: 'intent',
    defaultPendingComponent: PendingPage,
    defaultErrorComponent: ({ error, reset }) => <ErrorPage error={error} reset={reset} />,
    defaultNotFoundComponent: NotFoundPage,
    scrollRestoration: true,
  });
  // the automatic checks of a 503 page count their failures per address across remounts; an address that loads clean forgets them
  router.subscribe('onResolved', ({ toLocation }) => {
    if (!router.state.matches.some((m) => m.status === 'error')) forgetFailedChecks(toLocation.href);
  });
  return router;
}

export type AppRouter = ReturnType<typeof buildRouter>;
