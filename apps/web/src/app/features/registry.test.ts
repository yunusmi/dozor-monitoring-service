import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
    expect(registry.features.map((f) => f.id).sort()).toEqual(['flaky', 'incidents', 'login', 'reports', 'team']);
    expect(registry.routes.map((r) => r.path).sort()).toEqual(['/flaky', '/flaky/icon', '/incidents', '/incidents/$incidentId', '/incidents/boom', '/login', '/reports', '/settings/environments', '/settings/members', '/welcome']);
    expect(registry.navigation.map((n) => n.id)).toEqual(['incidents.nav', 'reports.nav', 'flaky.nav', 'flaky.nav-icon', 'team.nav', 'team.nav-envs']);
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

// I9: one feature with a broken value must be THAT feature's failure, never a crash of the registry (and so a blank panel).
describe('one broken feature never takes the registry down', () => {
  const good = feature('good');
  let restoreSink = setErrorSink(() => undefined);
  beforeEach(() => { restoreSink = setErrorSink(() => undefined); });
  afterEach(() => { setErrorSink(restoreSink); });

  it('a message value that is undefined, null, a number or a plural without "other" is a finding of that feature only', () => {
    for (const bad of [undefined, null, 5, {}, { one: 1, other: 'x' }, ['x']]) {
      const broken = { ns: 'broken', ru: { a: bad, b: 'Б' }, en: { a: 'A', b: 'B' } };
      const registry = build([ok('broken', feature('broken', { i18n: [broken as never] })), ok('good', good)], false);
      expect(registry.features.map((f) => f.id), JSON.stringify(bad) ?? 'undefined').toEqual(['good']);
      expect(registry.failures).toHaveLength(1);
      expect(registry.failures[0]?.problems.join(), JSON.stringify(bad) ?? 'undefined').toMatch(/must be a text or a plural object/);
    }
    expect(() => build([ok('broken', feature('broken', { i18n: [{ ns: 'broken', ru: { a: undefined }, en: { a: 'A' } } as never] }))])).toThrowError(FeatureRegistryError);
  });

  it('a feature whose fields throw when read (a getter) is isolated', () => {
    const evil = {
      get id(): string { throw new Error('getter exploded'); },
      i18n: [],
    };
    const registry = build([{ dir: 'evil', result: { ok: true, module: { default: evil } } }, ok('good', good)], false);
    expect(registry.features.map((f) => f.id)).toEqual(['good']);
    expect(registry.failures[0]?.problems.join()).toMatch(/getter exploded/);
  });

  it('a bundle that is not an object, a route that is null and a navigation list that is a string are findings, not crashes', () => {
    const f = { id: 'weird', i18n: [null, 7], routes: [null], navigation: 'x', commands: [undefined] };
    const result = validateFeature('weird', { default: f }, appMessages);
    expect(result.feature).toBeNull();
    expect(result.problems.length).toBeGreaterThan(3);
  });

  it('a loader that never settles fails that feature after the timeout; the rest of the panel starts', async () => {
    vi.useFakeTimers();
    try {
      const loaders = {
        '../features/good/feature.ts': () => Promise.resolve({ default: good }),
        '../features/stuck/feature.ts': () => new Promise<never>(() => undefined),
      };
      const pending = loadFeatures(loaders, { strict: false, appBundle: appMessages, loadTimeoutMs: 5000 });
      const reported: unknown[] = [];
      const previous = setErrorSink((e) => reported.push(e));
      await vi.advanceTimersByTimeAsync(5000);
      const registry = await pending;
      setErrorSink(previous);
      expect(registry.features.map((f) => f.id)).toEqual(['good']);
      expect(registry.failures[0]?.problems.join()).toMatch(/took longer than 5000 ms/);
      expect(reported).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a public route cannot use the shell layout (for /login that is a redirect loop)', () => {
    const m = messagesOf('alpha');
    const f = feature('alpha', { routes: [{ id: 'alpha.login', path: '/login', access: { kind: 'public' }, layout: 'shell', title: m.ref('title'), component: page }], navigation: [], commands: [] });
    expect(() => build([ok('alpha', f)])).toThrow(/public route cannot use the shell layout/);
  });

  it('duplicate navigation ids and duplicate command ids INSIDE one feature are detected', () => {
    const m = messagesOf('alpha');
    const nav = { id: 'alpha.nav', section: 'product', label: m.ref('title'), icon: Icon, to: '/alpha', order: 1 } as const;
    expect(() => build([ok('alpha', feature('alpha', { navigation: [nav, { ...nav, order: 2 }] }))])).toThrow(/duplicate navigation id/);
    const cmd = { id: 'alpha.go', label: m.ref('title'), action: { kind: 'navigate', to: '/alpha' } } as const;
    expect(() => build([ok('alpha', feature('alpha', { commands: [cmd, cmd] }))])).toThrow(/duplicate command id/);
  });

  it('the scope flag must be a boolean', () => {
    const m = messagesOf('alpha');
    const route = { id: 'alpha.home', path: '/alpha', access: { kind: 'role', minRole: 'admin', unrestrictedScope: 'yes' }, title: m.ref('title'), component: page };
    expect(() => build([ok('alpha', feature('alpha', { routes: [route as never], navigation: [], commands: [] }))])).toThrow(/unrestrictedScope must be true or false/);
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

// m6: the demo pages give way to real features
describe('optional (demo) features', () => {
  const optional = (dir: string, f: FeatureModule): Candidate => ({ dir, optional: true, result: { ok: true, module: { default: f } } });

  it('a real feature wins over an optional one with the same id, namespace or path; the optional one is skipped quietly, in strict mode too', () => {
    const real = feature('incidents');
    const demoSameId = feature('incidents');
    const demoSamePath = feature('demo-incidents', { routes: [{ id: 'demo-incidents.list', path: '/incidents', access: { kind: 'public' }, title: messagesOf('demo-incidents').ref('title'), component: page }], navigation: [], commands: [] });
    const demoOnly = feature('demo-only');
    for (const order of [[ok('incidents', real), optional('incidents', demoSameId), optional('demo-incidents', demoSamePath), optional('demo-only', demoOnly)], [optional('demo-only', demoOnly), optional('demo-incidents', demoSamePath), optional('incidents', demoSameId), ok('incidents', real)]]) {
      const registry = build(order, true);
      expect(registry.features.map((f) => f.id).sort()).toEqual(['demo-only', 'incidents']);
      expect(registry.failures).toEqual([]);
      expect(registry.skipped.map((f) => f.featureId).sort()).toEqual(['demo-incidents', 'incidents']);
      // the real one is the one that stayed
      expect(registry.features.find((f) => f.id === 'incidents')).toBe(real);
    }
  });

  it('a REAL feature that clashes with another real one is still a failure (only optional ones give way)', () => {
    expect(() => build([ok('alpha', feature('alpha', {}, 'shared')), ok('bravo', feature('bravo', {}, 'shared'))])).toThrow(/namespace "shared" is taken/);
  });

  it('an optional feature with a real defect of its own is still reported', () => {
    const broken = feature('broken-demo', { routes: [{ id: 'other.home', path: '/x', access: { kind: 'public' }, title: messagesOf('broken-demo').ref('title'), component: page }], navigation: [], commands: [] });
    expect(() => build([optional('broken-demo', broken)])).toThrow(/must start with/);
  });

  it('loadFeatures takes optional loaders after the real ones', async () => {
    const real = { '../features/incidents/feature.ts': () => Promise.resolve({ default: feature('incidents') }) };
    const demo = {
      './features/incidents/feature.ts': () => Promise.resolve({ default: feature('incidents') }),
      './features/extras/feature.ts': () => Promise.resolve({ default: feature('extras') }),
    };
    const registry = await loadFeatures(real, { strict: true, appBundle: appMessages, optionalLoaders: demo });
    expect(registry.features.map((f) => f.id).sort()).toEqual(['extras', 'incidents']);
    expect(registry.skipped.map((f) => f.featureId)).toEqual(['incidents']);
  });
});
