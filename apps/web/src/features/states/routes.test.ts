import { describe, expect, it } from 'vitest';
import { featureLoaders } from '../../app/discover';
import type { RouteAccess } from '../../app/features/contract';
import { validateFeature } from '../../app/features/registry';
import { appMessages } from '../../app/i18n/app-messages';
import { hasRole, type Role } from '../../app/session/types';
import { NOTICE_CTA_ROLES, NOTICE_TARGETS } from './Banners';
import { EMPTY_KINDS } from './ListEmpty';

// T-375 D5: the X7 buttons led to `/schedules/new` and `/agents/new`, which no feature registers (a 404 on the stand). A navigation to
// a path nobody registers still changes the location, so a test that only looked at the path passed. This one loads the REAL feature
// set through the app's own discovery and checks every target of the X7 and X8 buttons against the routes that exist.

interface Route {
  readonly path: string;
  readonly access: RouteAccess;
}

async function realRoutes(): Promise<Route[]> {
  const out: Route[] = [];
  for (const [file, load] of Object.entries(featureLoaders)) {
    const dir = /\/features\/([^/]+)\/feature\.ts$/.exec(file)?.[1] ?? file;
    const { feature } = validateFeature(dir, await load(), appMessages);
    for (const r of feature?.routes ?? []) out.push({ path: r.path, access: r.access });
  }
  return out;
}

/**
 * The route registered at exactly this path, or undefined. A target is a fixed screen, never an id: `/incidents/history` would be
 * matched by `/incidents/$incidentId` and open "no such incident", so a route with a parameter does not count.
 */
function routeOf(routes: readonly Route[], target: string): Route | undefined {
  return routes.find((r) => r.path === target);
}

/** May everybody the button is offered to (`minRole`, `unrestrictedScope`) open the route? Otherwise the button leads to "no access". */
function opens(access: RouteAccess, minRole: Role, unrestrictedScope: boolean): boolean {
  if (access.kind !== 'role') return true;
  return hasRole(minRole, access.minRole) && (access.unrestrictedScope !== true || unrestrictedScope);
}

describe('every X7/X8 button leads to a registered route its reader may open', () => {
  it('the real routes are loaded (the checks below are not vacuous)', async () => {
    const paths = (await realRoutes()).map((r) => r.path);
    expect(paths).toEqual(expect.arrayContaining(['/services/new', '/agents', '/profile', '/settings/notifications', '/oncall', '/incidents']));
    // a parameter route does not stand for a fixed screen
    expect(routeOf(await realRoutes(), '/incidents/history')).toBeUndefined();
    expect(routeOf(await realRoutes(), '/incidents')?.path).toBe('/incidents');
  });

  it('the paths of the defect are not routes (the matcher would catch them)', async () => {
    const routes = await realRoutes();
    for (const dead of ['/schedules/new', '/agents/new', '/incidents/history']) expect(routeOf(routes, dead), dead).toBeUndefined();
  });

  it('X7: each empty state with a target names a registered route that every member offered the button may open', async () => {
    const routes = await realRoutes();
    const problems: string[] = [];
    for (const [kind, def] of Object.entries(EMPTY_KINDS)) {
      if (def.to === undefined) continue;
      const route = routeOf(routes, def.to);
      if (route === undefined) problems.push(`${kind}: ${def.to} is not a route`);
      else if (!opens(route.access, def.minRole, def.unrestrictedScope === true)) problems.push(`${kind}: ${def.to} is closed to some of those offered the button`);
    }
    expect(problems).toEqual([]);
    // the kinds without a screen of their own: the caller gives the step (or there is none)
    expect(Object.entries(EMPTY_KINDS).filter(([, d]) => d.to === undefined).map(([k]) => k).sort()).toEqual(['incidents', 'schedules', 'search']);
  });

  it('X8: each banner button names a registered route (`updated` is not wired: no version endpoint, no changelog route yet)', async () => {
    const routes = await realRoutes();
    const problems: string[] = [];
    for (const [kind, to] of Object.entries(NOTICE_TARGETS)) {
      if (kind === 'updated') continue;
      const route = routeOf(routes, to);
      // the X8 readers all have the whole company in scope (DozorNotices)
      if (route === undefined) problems.push(`${kind}: ${to} is not a route`);
      else if (!opens(route.access, NOTICE_CTA_ROLES[kind as keyof typeof NOTICE_CTA_ROLES], true)) problems.push(`${kind}: ${to} is closed to its button's readers`);
    }
    expect(problems).toEqual([]);
  });
});
