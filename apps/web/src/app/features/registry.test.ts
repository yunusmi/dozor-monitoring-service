import { describe, expect, it } from 'vitest';
import { appMessages } from '../i18n/app-messages';
import { defineMessages } from '../i18n/messages';
import { setErrorSink } from '../report';
import { fixtureLoaders } from '../test/helpers';
import { defineFeature, type FeatureModule } from './contract';
import { featureLoaders } from '../discover';
import { FeatureRegistryError, buildRegistry, loadFeatures, pathShape, validateFeature, type Candidate } from './registry';

const Icon = () => null;
const page = () => Promise.resolve({ default: () => null });

function messagesOf(ns: string) {
  return defineMessages(ns, { ru: { title: 'Заголовок', other: 'Другое' }, en: { title: 'Title', other: 'Other' } });
}

function feature(id: string, patch: Partial<FeatureModule> = {}, ns = id): FeatureModule {
  const m = messagesOf(ns);
  return defineFeature({
    id,
    i18n: [m],
    routes: [{ id: `${id}.home`, path: `/${id}`, access: { kind: 'role', minRole: 'viewer' }, title: m.ref('title'), component: page }],
    navigation: [{ id: `${id}.nav`, section: 'product', label: m.ref('title'), icon: Icon, to: `/${id}`, order: 10 }],
    commands: [{ id: `${id}.go`, label: m.ref('other'), action: { kind: 'navigate', to: `/${id}` } }],
    ...patch,
  });
}

const ok = (dir: string, f: FeatureModule): Candidate => ({ dir, result: { ok: true, module: { default: f } } });
const build = (candidates: Candidate[], strict = true) => buildRegistry(candidates, { strict, appBundle: appMessages });

describe('discovery', () => {
  it('the app glob only ever yields features/<id>/feature.ts (a directory without that file is not a feature)', () => {
    for (const path of Object.keys(featureLoaders)) expect(path).toMatch(/^\.\.\/features\/[^/]+\/feature\.ts$/);
  });

  it('loads every feature.ts matched by a glob, with routes, navigation and messages merged, and sorted navigation', async () => {
    const registry = await loadFeatures(fixtureLoaders, { strict: true, appBundle: appMessages });
    expect(registry.features.map((f) => f.id).sort()).toEqual(['incidents', 'login', 'team']);
    expect(registry.routes.map((r) => r.path).sort()).toEqual(['/incidents', '/incidents/boom', '/login', '/settings/members']);
    expect(registry.navigation.map((n) => n.id)).toEqual(['incidents.nav', 'team.nav']);
    expect(registry.bundles.has('incidents')).toBe(true);
    expect(registry.bundles.has('app')).toBe(true);
    expect(registry.routes.find((r) => r.id === 'login.page')?.layout).toBe('bare');
    expect(registry.routes.find((r) => r.id === 'incidents.list')?.layout).toBe('shell');
    expect(registry.failures).toEqual([]);
  });

  it('the result does not depend on the order in which modules finished loading', () => {
    const a = ok('alpha', feature('alpha'));
    const b = ok('bravo', feature('bravo'));
    expect(build([a, b]).routes.map((r) => r.id)).toEqual(build([b, a]).routes.map((r) => r.id));
  });
});

describe('duplicates fail loudly', () => {
  it('two features with the same path (also with different $param names)', () => {
    const a = feature('alpha', { routes: [{ id: 'alpha.x', path: '/shared/$id', access: { kind: 'public' }, title: messagesOf('alpha').ref('title'), component: page }], navigation: [], commands: [] });
    const b = feature('bravo', { routes: [{ id: 'bravo.x', path: '/shared/$other', access: { kind: 'public' }, title: messagesOf('bravo').ref('title'), component: page }], navigation: [], commands: [] });
    expect(() => build([ok('alpha', a), ok('bravo', b)])).toThrowError(FeatureRegistryError);
    expect(() => build([ok('alpha', a), ok('bravo', b)])).toThrow(/already served by "alpha"/);
  });

  it('two features with the same i18n namespace', () => {
    const a = feature('alpha', {}, 'shared');
    const b = feature('bravo', {}, 'shared');
    expect(() => build([ok('alpha', a), ok('bravo', b)])).toThrow(/namespace "shared" is taken/);
  });

  it('a duplicate path or id inside one feature', () => {
    const m = messagesOf('alpha');
    const route = { id: 'alpha.a', path: '/alpha', access: { kind: 'public' }, title: m.ref('title'), component: page } as const;
    expect(() => build([ok('alpha', feature('alpha', { routes: [route, { ...route, id: 'alpha.b' }], navigation: [], commands: [] }))])).toThrow(/duplicate path/);
    expect(() => build([ok('alpha', feature('alpha', { routes: [route, { ...route, path: '/alpha/two' }], navigation: [], commands: [] }))])).toThrow(/duplicate id/);
  });

  it('the first feature by directory name wins in production; the other is left out and reported, the rest works', () => {
    const reported: unknown[] = [];
    const previous = setErrorSink((e) => reported.push(e));
    const a = feature('alpha', {}, 'shared');
    const b = feature('bravo', {}, 'shared');
    const c = feature('charlie');
    const registry = build([ok('charlie', c), ok('bravo', b), ok('alpha', a)], false);
    setErrorSink(previous);
    expect(registry.features.map((f) => f.id)).toEqual(['alpha', 'charlie']);
    expect(registry.failures.map((f) => f.featureId)).toEqual(['bravo']);
    expect(reported).toHaveLength(1);
  });
});

describe('broken modules', () => {
  it('a module that throws on import: strict throws with the cause listed; production isolates it', async () => {
    const loaders = {
      '../features/good/feature.ts': () => Promise.resolve({ default: feature('good') }),
      '../features/bad/feature.ts': () => Promise.reject(new Error('syntax boom')),
    };
    await expect(loadFeatures(loaders, { strict: true, appBundle: appMessages })).rejects.toThrow(/bad: feature.ts failed to load: syntax boom/);
    const reported: unknown[] = [];
    const previous = setErrorSink((e) => reported.push(e));
    const registry = await loadFeatures(loaders, { strict: false, appBundle: appMessages });
    setErrorSink(previous);
    expect(registry.features.map((f) => f.id)).toEqual(['good']);
    expect(registry.failures).toHaveLength(1);
    expect(reported).toEqual([expect.objectContaining({ message: 'syntax boom' })]);
  });

  it('a loader that throws synchronously is isolated too', async () => {
    const loaders = {
      '../features/bad/feature.ts': () => { throw new Error('sync boom'); },
    };
    const reported: unknown[] = [];
    const previous = setErrorSink((e) => reported.push(e));
    const registry = await loadFeatures(loaders, { strict: false, appBundle: appMessages });
    setErrorSink(previous);
    expect(registry.failures.map((f) => f.featureId)).toEqual(['bad']);
    expect(reported).toHaveLength(1);
  });

  it('a module without a default export, with the wrong id, or not an object', () => {
    expect(validateFeature('x', { other: 1 }, appMessages).problems.join()).toMatch(/export default defineFeature/);
    expect(validateFeature('x', { default: { id: 'y', i18n: [] } }, appMessages).problems.join()).toMatch(/must equal the directory name/);
    expect(validateFeature('x', null, appMessages).feature).toBeNull();
    expect(validateFeature('X_', { default: feature('x') }, appMessages).problems.join()).toMatch(/kebab-case/);
  });
});

describe('translations', () => {
  it('a missing en translation fails the feature', () => {
    const m = { ns: 'alpha', ru: { title: 'Заголовок', other: 'x' }, en: { title: 'Title' } };
    const f = feature('alpha', { i18n: [m] });
    expect(() => build([ok('alpha', f)])).toThrow(/"other" has no en translation/);
  });

  it('a route title, nav label or command that points to a missing key or a foreign namespace is rejected', () => {
    const m = messagesOf('alpha');
    const f = feature('alpha', {
      routes: [{ id: 'alpha.home', path: '/alpha', access: { kind: 'public' }, title: { ns: 'alpha', key: 'ghost' }, component: page }],
      navigation: [{ id: 'alpha.nav', section: 'product', label: { ns: 'bravo', key: 'title' }, icon: Icon, to: '/alpha', order: 1 }],
      commands: [{ id: 'alpha.cmd', label: m.ref('title'), keywords: { ns: 'alpha', key: 'nokeywords' }, action: { kind: 'navigate', to: '/alpha' } }],
    });
    const message = validateFeature('alpha', { default: f }, appMessages).problems.join('\n');
    expect(message).toMatch(/title: en:alpha.ghost does not exist|title: ru:alpha.ghost does not exist/);
    expect(message).toMatch(/namespace "bravo" is not one of this feature's/);
    expect(message).toMatch(/keywords: ru:alpha.nokeywords does not exist/);
  });

  it('the app namespace may be referenced; its own broken bundle is reported', () => {
    const f = feature('alpha', { routes: [{ id: 'alpha.home', path: '/alpha', access: { kind: 'public' }, title: appMessages.ref('brand'), component: page }], navigation: [], commands: [] });
    expect(build([ok('alpha', f)]).routes).toHaveLength(1);
    const broken = { ns: 'app', ru: { a: 'x' }, en: {} };
    expect(() => buildRegistry([], { strict: true, appBundle: broken })).toThrow(/"a" has no en translation/);
  });

  it('a feature may not claim the reserved namespace "app"', () => {
    const f = feature('alpha', {}, 'app');
    expect(() => build([ok('alpha', f)])).toThrow(/reserved/);
  });
});

describe('access is explicit (deny by default)', () => {
  const m = messagesOf('alpha');
  const route = (access: unknown) => feature('alpha', { routes: [{ id: 'alpha.home', path: '/alpha', access, title: m.ref('title'), component: page } as never], navigation: [], commands: [] });

  it('a route without access, with an unknown kind, or a role that does not exist is rejected', () => {
    expect(() => build([ok('alpha', route(undefined))])).toThrow(/access is required/);
    expect(() => build([ok('alpha', route({ kind: 'everyone' }))])).toThrow(/unknown access kind/);
    expect(() => build([ok('alpha', route({ kind: 'role', minRole: 'root' }))])).toThrow(/minRole/);
    expect(() => build([ok('alpha', route({ kind: 'role' }))])).toThrow(/minRole/);
  });

  it('the three kinds are accepted', () => {
    for (const access of [{ kind: 'public' }, { kind: 'signed-in' }, { kind: 'role', minRole: 'admin' }]) {
      expect(build([ok('alpha', route(access))]).routes).toHaveLength(1);
    }
  });

  it('a "run" command must declare minRole', () => {
    const f = feature('alpha', { commands: [{ id: 'alpha.run', label: m.ref('title'), action: { kind: 'run', run: () => undefined } }] });
    expect(() => build([ok('alpha', f)])).toThrow(/needs minRole/);
    const g = feature('alpha', { commands: [{ id: 'alpha.run', label: m.ref('title'), minRole: 'engineer', action: { kind: 'run', run: () => undefined } }] });
    expect(build([ok('alpha', g)]).commands).toHaveLength(1);
  });
});

describe('shape checks', () => {
  const m = messagesOf('alpha');

  it('path syntax: absolute, lower-case kebab, $param; no trailing slash, no uppercase, no empty segment', () => {
    for (const bad of ['alpha', '/Alpha', '/alpha/', '//alpha', '/alpha//x', '/al_pha', '/alpha/$', '/alpha/$1x', '']) {
      const f = feature('alpha', { routes: [{ id: 'alpha.x', path: bad, access: { kind: 'public' }, title: m.ref('title'), component: page }], navigation: [], commands: [] });
      expect(validateFeature('alpha', { default: f }, appMessages).problems.join(), bad).toMatch(/path/);
    }
    for (const good of ['/', '/alpha', '/alpha/beta-2', '/alpha/$id/edit']) {
      const f = feature('alpha', { routes: [{ id: 'alpha.x', path: good, access: { kind: 'public' }, title: m.ref('title'), component: page }], navigation: [], commands: [] });
      expect(validateFeature('alpha', { default: f }, appMessages).problems, good).toEqual([]);
    }
  });

  it('ids must carry the feature prefix', () => {
    const f = feature('alpha', { routes: [{ id: 'other.home', path: '/alpha', access: { kind: 'public' }, title: m.ref('title'), component: page }], navigation: [], commands: [] });
    expect(() => build([ok('alpha', f)])).toThrow(/must start with "alpha\."/);
  });

  it('a navigation entry must point to a static route of the same feature', () => {
    const bad = (to: string) => feature('alpha', { navigation: [{ id: 'alpha.nav', section: 'product', label: m.ref('title'), icon: Icon, to, order: 1 }], commands: [] });
    expect(() => build([ok('alpha', bad('/elsewhere'))])).toThrow(/static path of one of this feature's routes/);
    const dyn = feature('alpha', {
      routes: [{ id: 'alpha.d', path: '/alpha/$id', access: { kind: 'public' }, title: m.ref('title'), component: page }],
      navigation: [{ id: 'alpha.nav', section: 'product', label: m.ref('title'), icon: Icon, to: '/alpha/$id', order: 1 }],
      commands: [],
    });
    expect(() => build([ok('alpha', dyn)])).toThrow(/static path/);
  });

  it('order must be a finite number; section must be known', () => {
    const f = feature('alpha', { navigation: [{ id: 'alpha.nav', section: 'footer' as never, label: m.ref('title'), icon: Icon, to: '/alpha', order: Number.NaN }], commands: [] });
    const problems = validateFeature('alpha', { default: f }, appMessages).problems.join();
    expect(problems).toMatch(/section must be/);
    expect(problems).toMatch(/order must be a finite number/);
  });

  it('a command may navigate to another feature\'s route, but not to a route nobody serves', () => {
    const a = feature('alpha');
    const b = feature('bravo', { commands: [{ id: 'bravo.to-alpha', label: messagesOf('bravo').ref('title'), action: { kind: 'navigate', to: '/alpha' } }] });
    expect(build([ok('alpha', a), ok('bravo', b)]).commands.map((c) => c.id)).toContain('bravo.to-alpha');
    const c = feature('charlie', { commands: [{ id: 'charlie.ghost', label: messagesOf('charlie').ref('title'), action: { kind: 'navigate', to: '/nowhere' } }] });
    expect(() => build([ok('charlie', c)])).toThrow(/no route serves "\/nowhere"/);
  });

  it('navigation sorts by order, then id', () => {
    const mk = (id: string, order: number) => feature(id, { navigation: [{ id: `${id}.nav`, section: 'product', label: messagesOf(id).ref('title'), icon: Icon, to: `/${id}`, order }] });
    const registry = build([ok('alpha', mk('alpha', 20)), ok('bravo', mk('bravo', 10)), ok('charlie', mk('charlie', 10))]);
    expect(registry.navigation.map((n) => n.id)).toEqual(['bravo.nav', 'charlie.nav', 'alpha.nav']);
  });

  it('pathShape treats parameter names as equal', () => {
    expect(pathShape('/a/$x/b/$y')).toBe('/a/$/b/$');
  });
});
