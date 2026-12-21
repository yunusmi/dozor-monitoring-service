import {
  Outlet,
  createRootRouteWithContext,
  createRoute,
  createRouter,
  lazyRouteComponent,
  type AnyRoute,
  type RouterHistory,
} from '@tanstack/react-router';
import { appMessages } from '../i18n/app-messages';
import type { AppServices } from '../services';
import { BareLayout, Shell } from '../shell/Shell';
import { ONBOARDING_PATH, requireAccess, requireSession } from './guards';
import { ErrorPage, NotFoundPage, PendingPage } from './pages';
import { RouteEffects, SkipLink } from './RouteEffects';
import './title';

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
    notFoundComponent: () => <main id="main" tabIndex={-1} className="app-bare"><NotFoundPage /></main>,
    errorComponent: ({ error, reset }) => <main id="main" tabIndex={-1} className="app-bare"><ErrorPage error={error} reset={reset} /></main>,
  });

  const shell = createRoute({
    getParentRoute: () => root,
    id: 'shell',
    beforeLoad: ({ location }) => requireSession(services, location, { loginPath: login, onboardingPath: onboarding }),
    component: Shell,
    notFoundComponent: NotFoundPage,
    // The session gate failed (no session, bootstrap error): there is no shell to show around the message.
    errorComponent: ({ error, reset }) => <main id="main" tabIndex={-1} className="app-bare"><ErrorPage error={error} reset={reset} /></main>,
  });
  // Unknown paths end here, INSIDE the shell (the sidebar stays), not in the bare root.
  const unknown = createRoute({
    getParentRoute: () => shell,
    path: '$',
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
          component: lazyRouteComponent(r.component),
        }),
      );

  const tree = root.addChildren([shell.addChildren([...children('shell'), unknown]), bare.addChildren(children('bare'))]);

  return createRouter({
    routeTree: tree,
    context: { services },
    ...(history ? { history } : {}),
    defaultPreload: 'intent',
    defaultPendingComponent: PendingPage,
    defaultErrorComponent: ({ error, reset }) => <ErrorPage error={error} reset={reset} />,
    defaultNotFoundComponent: NotFoundPage,
    scrollRestoration: true,
  });
}

export type AppRouter = ReturnType<typeof buildRouter>;
