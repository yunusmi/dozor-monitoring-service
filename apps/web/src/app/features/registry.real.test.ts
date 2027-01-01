// @vitest-environment jsdom
// Needed (T-455): a `.ts` test is picked by the `node` project of vitest.workspace.ts, and this docblock switches the file to jsdom
// ("a docblock still wins" there) for the states pages rendered below; without it `renderApp` has no document.
import { cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { featureLoaders } from '../discover';
import { appMessages } from '../i18n/app-messages';
import { renderApp, snapshotWithRole, takeUnexpectedErrors } from '../test/helpers';
import type { FeatureModule } from './contract';
import { loadFeatures, pathShape, validateFeature } from './registry';

// The other registry tests run on fixtures. This one loads the REAL feature set through the app's own discovery (the glob of
// app/discover.ts), so a clash between two real features (T-336: `/maintenance` of X4 and of the states pages) fails here and not
// only at start in the browser, where strict mode throws and production silently drops the losing feature.

afterEach(() => {
  cleanup();
  expect(takeUnexpectedErrors()).toEqual([]);
});

const DIR = /\/features\/([^/]+)\/feature\.ts$/;

interface Loaded {
  readonly dir: string;
  readonly feature: FeatureModule | null;
  readonly problems: readonly string[];
}

async function loadReal(): Promise<Loaded[]> {
  const entries = Object.entries(featureLoaders).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return Promise.all(entries.map(async ([path, load]) => {
    const dir = DIR.exec(path)?.[1] ?? path;
    const { feature, problems } = validateFeature(dir, await load(), appMessages);
    return { dir, feature, problems };
  }));
}

/** `key -> owners`, kept only where more than one owner claims the key. */
function clashesOf(claims: readonly (readonly [string, string])[]): string[] {
  const owners = new Map<string, string[]>();
  for (const [key, owner] of claims) owners.set(key, [...(owners.get(key) ?? []), owner]);
  return [...owners].filter(([, list]) => list.length > 1).map(([key, list]) => `${key}: ${list.join(', ')}`);
}

describe('the real feature set', () => {
  it('discovery finds the real features (the check below is not vacuous)', async () => {
    const dirs = (await loadReal()).map((l) => l.dir);
    expect(dirs).toEqual(expect.arrayContaining(['maintenance', 'states', 'incidents', 'checks']));
  });

  it('every feature is valid on its own', async () => {
    const broken = (await loadReal()).filter((l) => l.problems.length > 0 || l.feature === null).map((l) => `${l.dir}: ${l.problems.join('; ')}`);
    expect(broken).toEqual([]);
  });

  it('no two features claim the same id, namespace, route path, route id, navigation id or command id', async () => {
    const features = (await loadReal()).flatMap((l) => (l.feature === null ? [] : [l.feature]));
    const claims = (pick: (f: FeatureModule) => readonly string[]) => features.flatMap((f) => pick(f).map((key) => [key, f.id] as const));
    expect({
      ids: clashesOf(claims((f) => [f.id])),
      namespaces: clashesOf(claims((f) => f.i18n.map((b) => b.ns))),
      // the router does not tell `/x/$id` from `/x/$other`
      paths: clashesOf(claims((f) => (f.routes ?? []).map((r) => pathShape(r.path)))),
      routeIds: clashesOf(claims((f) => (f.routes ?? []).map((r) => r.id))),
      navigation: clashesOf(claims((f) => (f.navigation ?? []).map((n) => n.id))),
      commands: clashesOf(claims((f) => (f.commands ?? []).map((c) => c.id))),
    }).toEqual({ ids: [], namespaces: [], paths: [], routeIds: [], navigation: [], commands: [] });
  });

  it('the strict registry (as in dev and tests) accepts every real feature, and the contested paths go to the right owners', async () => {
    const dirs = (await loadReal()).map((l) => l.dir);
    const registry = await loadFeatures(featureLoaders, { strict: true, appBundle: appMessages });
    expect(registry.failures).toEqual([]);
    expect(registry.skipped).toEqual([]);
    expect(registry.features.map((f) => f.id).sort()).toEqual([...dirs].sort());
    const owner = (path: string) => registry.routes.find((r) => r.path === path);
    // X4, scheduled maintenance windows of the customer's services, keeps its address
    expect(owner('/maintenance')).toMatchObject({ id: 'maintenance.page', featureId: 'maintenance' });
    // X8: Dozor's own states, public pages without the shell
    expect(owner('/offline')).toMatchObject({ id: 'states.offline', featureId: 'states', layout: 'bare' });
    expect(owner('/server-error')).toMatchObject({ id: 'states.server-error', featureId: 'states', layout: 'bare' });
    expect(owner('/down-for-maintenance')).toMatchObject({ id: 'states.maintenance', featureId: 'states', layout: 'bare' });
  });
});

describe('the states pages render inside the real app', () => {
  const pages = [
    ['/offline', 'Нет интернета', 'Нет интернета'],
    ['/server-error', 'Dozor сейчас не отвечает', 'Dozor не отвечает'],
    ['/down-for-maintenance', 'Плановые работы', 'Плановые работы'],
  ] as const;

  for (const [path, heading, title] of pages) {
    for (const signedOut of [false, true]) {
      it(`${path} ${signedOut ? 'without a session' : 'for a signed-in member'}`, async () => {
        await renderApp({ path, fake: signedOut ? { signedOut: true } : { snapshot: snapshotWithRole('viewer') }, boot: { loaders: featureLoaders } });
        // a whole-window error page: its title is the one h1 of the document
        const h1 = await screen.findByRole('heading', { level: 1, name: heading });
        expect(screen.getAllByRole('heading', { level: 1 })).toEqual([h1]);
        await waitFor(() => { expect(document.title).toContain(title); });
      });
    }
  }

  it('/maintenance stays the X4 page: without a session it asks to sign in instead of showing the states page', async () => {
    const app = await renderApp({ path: '/maintenance', fake: { signedOut: true }, boot: { loaders: featureLoaders } });
    await waitFor(() => { expect(app.app.router.state.location.pathname).not.toBe('/maintenance'); });
    expect(screen.queryByRole('heading', { name: 'Плановые работы', level: 2 })).toBeNull();
  });
});
