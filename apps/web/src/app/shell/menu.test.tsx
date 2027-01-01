// @vitest-environment jsdom
import { Cube } from '@phosphor-icons/react/dist/ssr/Cube';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { demoLoaders } from '../demo';
import { featureLoaders } from '../discover';
import { defineFeature } from '../features/contract';
import { loadFeatures, type FeatureRegistry, type RegisteredNav } from '../features/registry';
import { appMessages } from '../i18n/app-messages';
import { defineMessages, type Locale } from '../i18n/messages';
import { canAccess } from '../session/access';
import type { SessionState } from '../session/store';
import { fixtureLoaders, renderApp, snapshotWithRole, takeUnexpectedErrors } from '../test/helpers';
import { SECTION_OF, SETTINGS_ENTRY_ID, buildNavModel, envSwitchTarget, profileTarget, settingsGroups } from './nav';

// T-344: the menu of the handoff (README "Оболочки экранов"), checked on the REAL feature set, and its shell parts on fixtures.

afterEach(() => {
  cleanup();
  expect(takeUnexpectedErrors()).toEqual([]);
});
beforeEach(() => {
  localStorage.clear();
});

const APP_MENU_RU = ['Обзор', 'Сервисы', 'Инциденты', 'Дежурства', 'Статус-страницы', 'Окружения', 'Агенты', 'Настройки'];
const SETTINGS_MENU_RU = ['Все проверки', 'Правила алертов', 'Уведомления', 'Участники и роли', 'API-токены', 'Секреты', 'Окружения и интеграции', 'Компания', 'Журнал действий'];
const APP_MENU_EN = ['Overview', 'Services', 'Incidents', 'On-call', 'Status pages', 'Environments', 'Agents', 'Settings'];
const SETTINGS_MENU_EN = ['All checks', 'Alert rules', 'Notifications', 'Members and roles', 'API tokens', 'Secrets', 'Environments and integrations', 'Company', 'Audit log'];

function signedIn(role: string, unrestrictedScope = true): SessionState {
  const snapshot = snapshotWithRole(role, { unrestrictedScope });
  const company = snapshot.companies[0] ?? null;
  return { status: 'authenticated', snapshot, company, environment: company?.environments[0] ?? null };
}

let real: FeatureRegistry;
beforeAll(async () => {
  real = await loadFeatures(featureLoaders, { strict: true, appBundle: appMessages });
});

function label(entry: RegisteredNav, locale: Locale, registry: FeatureRegistry = real): string {
  const bundle = registry.bundles.get(entry.label.ns);
  const text = bundle?.[locale][entry.label.key];
  if (typeof text !== 'string') throw new Error(`no ${locale} text for ${entry.label.ns}.${entry.label.key}`);
  return text;
}

function menus(state: SessionState, pathname = '/', locale: Locale = 'ru') {
  const model = buildNavModel(real, state, pathname);
  return { model, product: model.product.map((e) => label(e, locale)), settings: model.settings.map((e) => label(e, locale)) };
}

describe('the menu of the handoff on the real features', () => {
  it('groups the allowed registry entries once each and skips empty groups', () => {
    const groups = settingsGroups(menus(signedIn('owner')).model.settings);
    expect(groups.map((g) => [g.label, g.entries.map((e) => label(e, 'en'))])).toEqual([
      ['checksGroup', ['All checks', 'Alert rules', 'Notifications']],
      ['teamGroup', ['Members and roles', 'API tokens', 'Secrets', 'Audit log']],
      ['companyGroup', ['Company', 'Environments and integrations']],
    ]);
    expect(settingsGroups(menus(signedIn('viewer', false)).model.settings).map((g) => g.label)).toEqual(['checksGroup', 'companyGroup']);
  });

  it('an owner gets the app menu and the settings menu of README "Оболочки экранов", in that order, and nothing else', () => {
    const { product, settings } = menus(signedIn('owner'));
    expect(product).toEqual(APP_MENU_RU);
    expect(settings).toEqual(SETTINGS_MENU_RU);
  });

  it('in English', () => {
    const { product, settings } = menus(signedIn('owner'), '/', 'en');
    expect(product).toEqual(APP_MENU_EN);
    expect(settings).toEqual(SETTINGS_MENU_EN);
  });

  it('no screen of the real features is left out of the spec menu by accident: every entry is one of the handoff', () => {
    const all = real.navigation.map((e) => label(e, 'ru'));
    expect(all.filter((l) => !APP_MENU_RU.includes(l) && !SETTINGS_MENU_RU.includes(l))).toEqual([]);
    // and each entry appears once (the shell adds "Настройки", no feature does)
    expect(new Set(all).size).toBe(all.length);
    expect(all).not.toContain('Настройки');
  });

  it('the screens taken out of the menu stay reachable from the Ctrl+K palette', () => {
    const commandTargets = new Set(real.commands.flatMap((c) => (c.action.kind === 'navigate' ? [c.action.to] : [])));
    for (const to of ['/dependencies', '/analytics', '/slo', '/maintenance', '/profile', '/settings/escalation', '/settings/imports', '/settings/templates', '/settings/security', '/settings/sessions']) {
      expect(real.routes.some((r) => r.path === to), to).toBe(true);
      expect(commandTargets.has(to), to).toBe(true);
    }
  });

  it('"Настройки" opens the first settings page (G1 "Все проверки"); on it the sidebar is the settings menu with that entry marked', () => {
    const { model } = menus(signedIn('viewer'));
    const settingsEntry = model.product.at(-1);
    expect(settingsEntry?.id).toBe(SETTINGS_ENTRY_ID);
    expect(settingsEntry?.to).toBe('/settings/checks');
    const onIt = buildNavModel(real, signedIn('viewer'), '/settings/checks');
    expect(onIt.settingsMode).toBe(true);
    expect(onIt.active?.id).toBe('checks.all.nav');
  });

  it('S1 "Окружения" is an entry of the app menu, so its page keeps the app menu', () => {
    const model = buildNavModel(real, signedIn('owner'), '/settings/environments');
    expect(model.settingsMode).toBe(false);
    expect(model.active?.id).toBe('environments.nav');
  });

  it('gating stays as each feature declares it: an entry is shown exactly when its route may be opened', () => {
    for (const [role, unrestricted] of [['owner', true], ['admin', true], ['admin', false], ['engineer', true], ['engineer', false], ['viewer', true], ['viewer', false], ['nobody', true]] as const) {
      const state = signedIn(role, unrestricted);
      const { model } = menus(state);
      const shown = new Set([...model.product, ...model.settings].map((e) => e.id));
      for (const entry of real.navigation) {
        const route = real.routes.find((r) => r.path === entry.to);
        if (route === undefined) throw new Error(entry.id);
        expect(shown.has(entry.id), `${role}/${String(unrestricted)}: ${entry.id}`).toBe(canAccess(route.access, state));
      }
    }
  });

  it('the exact menus per role and scope (pinned: a change of the access of any feature shows up here)', () => {
    const LIMITED_APP = APP_MENU_RU.filter((l) => l !== 'Агенты');
    const VIEWER_SETTINGS = ['Все проверки', 'Правила алертов', 'Уведомления', 'Участники и роли', 'Окружения и интеграции', 'Компания'];
    const LIMITED_SETTINGS = ['Все проверки', 'Правила алертов', 'Компания'];
    const expected: readonly (readonly [string, boolean, readonly string[], readonly string[]])[] = [
      ['owner', true, APP_MENU_RU, SETTINGS_MENU_RU],
      ['admin', true, APP_MENU_RU, SETTINGS_MENU_RU],
      ['admin', false, LIMITED_APP, LIMITED_SETTINGS],
      ['engineer', true, APP_MENU_RU, VIEWER_SETTINGS],
      ['engineer', false, LIMITED_APP, LIMITED_SETTINGS],
      ['viewer', true, APP_MENU_RU, VIEWER_SETTINGS],
      ['viewer', false, LIMITED_APP, LIMITED_SETTINGS],
      ['nobody', true, [], []],
    ];
    for (const [role, unrestricted, product, settings] of expected) {
      const got = menus(signedIn(role, unrestricted));
      expect({ role, unrestricted, product: got.product, settings: got.settings }).toEqual({ role, unrestricted, product, settings });
    }
  });

  it('nobody signed in, or a role the client does not know: no settings, so no "Настройки"', () => {
    expect(buildNavModel(real, { status: 'signed-out' }, '/').product).toEqual([]);
    const unknown = menus(signedIn('superuser'));
    expect(unknown.settings).toEqual([]);
    expect(unknown.product).not.toContain('Настройки');
  });

  describe('screens without an entry keep their section (SECTION_OF)', () => {
    const at = (path: string, state = signedIn('owner')) => buildNavModel(real, state, path);
    it('every listed screen and parent exists among the real features', () => {
      for (const [path, parent] of Object.entries(SECTION_OF)) {
        expect(real.routes.some((r) => r.path === path), path).toBe(true);
        expect(real.navigation.some((n) => n.id === parent), parent).toBe(true);
      }
    });
    it('the marked entry and the menu as the mockups place them', () => {
      const cases: readonly (readonly [string, string | null, boolean])[] = [
        ['/analytics', 'incidents.nav', false],
        ['/settings/escalation', 'oncall.nav', false],
        ['/settings/templates', 'alerting.notifications.nav', true],
        ['/dependencies', 'services.nav', false],
        ['/slo', 'services.nav', false],
        ['/maintenance', 'status.nav', false],
        ['/settings/security', null, true],
        ['/settings/sessions', null, true],
        ['/settings/imports', null, true],
        ['/profile', null, false],
      ];
      for (const [path, active, settingsMode] of cases) {
        const model = at(path);
        expect({ path, active: model.active?.id ?? null, settingsMode: model.settingsMode }).toEqual({ path, active, settingsMode });
      }
    });
    it('a parent the member may not open marks nothing; a settings page still keeps the settings menu while there is one', () => {
      const limited = at('/settings/templates', signedIn('admin', false));
      expect(limited.active).toBeNull();
      expect(limited.settingsMode).toBe(true);
      expect(at('/settings/security', signedIn('superuser')).settingsMode).toBe(false);
    });
    it('a real entry always wins over the list (an entity page of the section)', () => {
      expect(at('/incidents/abc').active?.id).toBe('incidents.nav');
    });
  });

  it('an environment switch keeps a page with a static address and leaves an entity page for its section', () => {
    const target = (path: string) => envSwitchTarget(real, path, buildNavModel(real, signedIn('owner'), path).active);
    for (const path of ['/dependencies', '/analytics', '/slo', '/maintenance', '/settings/escalation', '/settings/templates', '/profile', '/incidents', '/']) expect(target(path), path).toBeNull();
    expect(target('/incidents/abc')).toBe('/incidents');
    expect(target('/services/abc/checks/new')).toBe('/services');
    expect(target('/incidents/abc/postmortem')).toBe('/incidents');
    expect(envSwitchTarget(real, '/nowhere/abc', null)).toBe('/');
  });

  it('the profile is linked when its route exists and may be opened', () => {
    expect(profileTarget(real, signedIn('viewer'))).toBe('/profile');
    expect(profileTarget(real, { status: 'signed-out' })).toBeNull();
    expect(profileTarget({ routes: [] }, signedIn('owner'))).toBeNull();
  });
});

// T-541: the public demo showed "Настройки" twice (the stub feature of app/demo/features/sections had its own entry next to the one the
// shell adds). The demo registry is built as app/demo/static.tsx builds it: the real features plus the demo pages as optional loaders.
describe('the menu of the public demo (real features + demo feature set)', () => {
  let demo: FeatureRegistry;
  beforeAll(async () => {
    demo = await loadFeatures(featureLoaders, { strict: true, appBundle: appMessages, optionalLoaders: demoLoaders });
  });

  const SETTINGS_LABEL = { ru: 'Настройки', en: 'Settings' } as const;
  const EXPECTED = { ru: [APP_MENU_RU, SETTINGS_MENU_RU], en: [APP_MENU_EN, SETTINGS_MENU_EN] } as const;

  for (const locale of ['ru', 'en'] as const) {
    it(`exactly one "${SETTINGS_LABEL[locale]}", in the real panel and in the demo (${locale})`, () => {
      for (const [name, registry] of [['real', real], ['demo', demo]] as const) {
        const model = buildNavModel(registry, signedIn('owner'), '/');
        const product = model.product.map((e) => label(e, locale, registry));
        const settings = model.settings.map((e) => label(e, locale, registry));
        expect(product.filter((l) => l === SETTINGS_LABEL[locale]), name).toHaveLength(1);
        expect(model.product.filter((e) => e.id === SETTINGS_ENTRY_ID), name).toHaveLength(1);
        // the demo shows the menu of the handoff, the same as the panel
        expect({ name, product, settings }).toEqual({ name, product: EXPECTED[locale][0], settings: EXPECTED[locale][1] });
      }
    });
  }

  it('no feature of the demo set brings a "Настройки" entry of its own (the shell adds the only one)', () => {
    const labels = demo.navigation.flatMap((e) => [label(e, 'ru', demo), label(e, 'en', demo)]);
    expect(labels.filter((l) => l === SETTINGS_LABEL.ru || l === SETTINGS_LABEL.en)).toEqual([]);
    expect(new Set(demo.navigation.map((e) => e.id)).size).toBe(demo.navigation.length);
  });

  it('the demo pages give way to the real features of the same id, so every entry comes from a real feature', () => {
    const demoIds = Object.keys(demoLoaders).map((path) => /\/features\/([^/]+)\/feature\.ts$/.exec(path)?.[1]);
    expect(demoIds.length).toBeGreaterThan(0);
    for (const id of demoIds) expect(real.features.some((f) => f.id === id), String(id)).toBe(true);
    expect(demo.navigation.map((e) => e.id).sort()).toEqual(real.navigation.map((e) => e.id).sort());
  });
});

// ---- the shell parts on fixtures -------------------------------------------------------------------------------------------------

const probeMessages = defineMessages('profile-probe', { ru: { title: 'Мой профиль (проба)' }, en: { title: 'My profile (probe)' } });
const withProfile = {
  ...fixtureLoaders,
  '/src/features/profile-probe/feature.ts': () =>
    Promise.resolve({
      default: defineFeature({
        id: 'profile-probe',
        i18n: [probeMessages],
        routes: [{ id: 'profile-probe.page', path: '/profile', access: { kind: 'signed-in' }, title: probeMessages.ref('title'), component: () => Promise.resolve({ default: () => <h1>profile-page</h1> }) }],
      }),
    }),
};

// a fixture feature with an entry of the settings group that every member may open (the team fixture is for admins)
const openMessages = defineMessages('open-settings', { ru: { title: 'Открытая настройка' }, en: { title: 'Open setting' } });
const withOpenSettings = {
  ...fixtureLoaders,
  '/src/features/open-settings/feature.ts': () =>
    Promise.resolve({
      default: defineFeature({
        id: 'open-settings',
        i18n: [openMessages],
        routes: [{ id: 'open-settings.page', path: '/settings/open', access: { kind: 'role', minRole: 'viewer' }, title: openMessages.ref('title'), component: () => Promise.resolve({ default: () => <h1>open-settings-page</h1> }) }],
        navigation: [{ id: 'open-settings.nav', section: 'settings', label: openMessages.ref('title'), icon: Cube, to: '/settings/open', order: 99 }],
      }),
    }),
};

describe('"Настройки" in the shell', () => {
  it('is the last entry of the app menu and opens the first settings page this member may open', async () => {
    const { app } = await renderApp({ width: 1440, path: '/incidents', fake: { snapshot: snapshotWithRole('owner') } });
    const nav = await screen.findByRole('navigation', { name: 'Основное меню' });
    const links = within(nav).getAllByRole('link').filter((a) => a.closest('.app-nav-group') !== null);
    expect(links.at(-1)?.textContent).toBe('Настройки');
    expect(links.at(-1)?.getAttribute('href')).toBe('/settings/members');
    fireEvent.click(within(nav).getByRole('link', { name: 'Настройки' }));
    await waitFor(() => { expect(app.router.state.location.pathname).toBe('/settings/members'); });
    const settings = await screen.findByRole('navigation', { name: 'Настройки' });
    expect(within(settings).getByRole('link', { name: 'Участники и роли' }).getAttribute('aria-current')).toBe('page');
  });

  it('a member who may open no settings page gets no "Настройки"; one who may open another gets that one', async () => {
    await renderApp({ width: 1440, path: '/incidents', fake: { snapshot: snapshotWithRole('viewer') } });
    const nav = await screen.findByRole('navigation', { name: 'Основное меню' });
    await within(nav).findByRole('link', { name: /Инциденты/ });
    expect(within(nav).queryByRole('link', { name: 'Настройки' })).toBeNull();
    cleanup();
    await renderApp({ width: 1440, path: '/incidents', fake: { snapshot: snapshotWithRole('viewer') }, boot: { loaders: withOpenSettings } });
    const nav2 = await screen.findByRole('navigation', { name: 'Основное меню' });
    expect((await within(nav2).findByRole('link', { name: 'Настройки' })).getAttribute('href')).toBe('/settings/open');
  });

  it('is in the icon rail and in the drawer too', async () => {
    await renderApp({ width: 834, path: '/incidents', fake: { snapshot: snapshotWithRole('owner') } });
    const rail = await screen.findByRole('navigation', { name: 'Меню (узкая панель)' });
    expect(within(rail).getByRole('link', { name: 'Настройки' }).getAttribute('href')).toBe('/settings/members');
    cleanup();
    await renderApp({ width: 390, path: '/incidents', fake: { snapshot: snapshotWithRole('owner') } });
    fireEvent.click(await screen.findByRole('button', { name: 'Открыть меню' }));
    const drawer = await screen.findByRole('navigation', { name: 'Основное меню' });
    expect(within(drawer).getByRole('button', { name: 'Настройки' })).toBeTruthy();
  });

  it('in English', async () => {
    const base = snapshotWithRole('owner');
    await renderApp({ width: 1440, path: '/incidents', fake: { snapshot: { ...base, user: { ...base.user, locale: 'en' } } } });
    const nav = await screen.findByRole('navigation', { name: 'Main menu' });
    expect(await within(nav).findByRole('link', { name: 'Settings' })).toBeTruthy();
  });
});

describe('"Мой профиль" (X1 has no menu entry)', () => {
  it('sits at the bottom of the wide sidebar, opens the profile and is marked there', async () => {
    const { app } = await renderApp({ width: 1440, path: '/incidents', fake: { snapshot: snapshotWithRole('viewer') }, boot: { loaders: withProfile } });
    const nav = await screen.findByRole('navigation', { name: 'Основное меню' });
    const link = await within(nav).findByRole('link', { name: 'Мой профиль' });
    expect(link.getAttribute('href')).toBe('/profile');
    expect(link.closest('.app-nav-group')).toBeNull();
    fireEvent.click(link);
    await screen.findByRole('heading', { name: 'profile-page' });
    expect(app.router.state.location.pathname).toBe('/profile');
    expect(within(screen.getByRole('navigation', { name: 'Основное меню' })).getByRole('link', { name: 'Мой профиль' }).getAttribute('aria-current')).toBe('page');
  });

  it('is in the drawer (closing it) and in the avatar menu of the compact layouts', async () => {
    const { app } = await renderApp({ width: 390, path: '/incidents', fake: { snapshot: snapshotWithRole('viewer') }, boot: { loaders: withProfile } });
    fireEvent.click(await screen.findByRole('button', { name: 'Открыть меню' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('link', { name: 'Мой профиль' }));
    await screen.findByRole('heading', { name: 'profile-page' });
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    await act(async () => { await app.router.navigate({ to: '/incidents' }); });
    fireEvent.click(screen.getByRole('button', { name: /^Профиль: / }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Мой профиль' }));
    await screen.findByRole('heading', { name: 'profile-page' });
  });

  it('without a profile route there is no link and no menu item', async () => {
    await renderApp({ width: 1440, path: '/incidents', fake: { snapshot: snapshotWithRole('viewer') } });
    const nav = await screen.findByRole('navigation', { name: 'Основное меню' });
    await within(nav).findByRole('link', { name: /Инциденты/ });
    expect(within(nav).queryByRole('link', { name: 'Мой профиль' })).toBeNull();
    cleanup();
    await renderApp({ width: 834, path: '/incidents', fake: { snapshot: snapshotWithRole('viewer') } });
    fireEvent.click(await screen.findByRole('button', { name: /^Профиль: / }));
    await screen.findAllByRole('menuitem');
    expect(screen.queryByRole('menuitem', { name: 'Мой профиль' })).toBeNull();
  });
});

// D15 (found by the T-374 E2E run): the visible initials of the avatar trigger contradicted its name "Профиль: <name>" (axe
// label-content-name-mismatch). The initials are drawn by CSS from data-initials; the trigger has no text, its name is unchanged.
describe('the avatar trigger of the compact layouts (D15)', () => {
  const cases = [
    { locale: 'ru', name: 'Профиль: Аня Ковалёва' },
    { locale: 'en', name: 'Profile: Аня Ковалёва' },
  ] as const;
  for (const c of cases) {
    it(`has no text node for the initials and keeps its name (${c.locale})`, async () => {
      const base = snapshotWithRole('viewer');
      await renderApp({ width: 834, path: '/incidents', fake: { snapshot: { ...base, user: { ...base.user, locale: c.locale } } } });
      const trigger = await screen.findByRole('button', { name: c.name });
      expect(trigger.textContent).toBe('');
      const avatar = trigger.querySelector('.app-avatar-initials');
      expect(avatar?.getAttribute('data-initials')).toBe('АК');
      expect(avatar?.getAttribute('aria-hidden')).toBe('true');
      expect(avatar?.childNodes.length).toBe(0);
    });
  }
});

// Screens without a menu entry inside the app: probe features with the real ids of the parents (services.nav, alerting.notifications.nav);
// the fixtures bring incidents.nav.
const sectionMessages = defineMessages('section-probe', {
  ru: { services: 'Сервисы', deps: 'Зависимости', analytics: 'Аналитика', notif: 'Уведомления', tpl: 'Шаблоны сообщений' },
  en: { services: 'Services', deps: 'Dependencies', analytics: 'Analytics', notif: 'Notifications', tpl: 'Message templates' },
});
const page = (text: string) => () => Promise.resolve({ default: () => <h1>{text}</h1> });
const viewer = { kind: 'role', minRole: 'viewer' } as const;
const withSections = {
  ...fixtureLoaders,
  '/src/features/services/feature.ts': () => Promise.resolve({
    default: defineFeature({
      id: 'services',
      i18n: [sectionMessages],
      routes: [
        { id: 'services.list', path: '/services', access: viewer, title: sectionMessages.ref('services'), component: page('services-page') },
        { id: 'services.deps', path: '/dependencies', access: viewer, title: sectionMessages.ref('deps'), component: page('dependencies-page') },
        { id: 'services.analytics', path: '/analytics', access: viewer, title: sectionMessages.ref('analytics'), component: page('analytics-page') },
      ],
      navigation: [{ id: 'services.nav', section: 'product', label: sectionMessages.ref('services'), icon: Cube, to: '/services', order: 20 }],
    }),
  }),
  '/src/features/alerting/feature.ts': () => Promise.resolve({
    default: defineFeature({
      id: 'alerting',
      i18n: [defineMessages('alerting-probe', { ru: { notif: 'Уведомления', tpl: 'Шаблоны сообщений' }, en: { notif: 'Notifications', tpl: 'Message templates' } })],
      routes: [
        { id: 'alerting.notifications', path: '/settings/notifications', access: viewer, title: { ns: 'alerting-probe', key: 'notif' }, component: page('notifications-page') },
        { id: 'alerting.templates', path: '/settings/templates', access: viewer, title: { ns: 'alerting-probe', key: 'tpl' }, component: page('templates-page') },
      ],
      navigation: [{ id: 'alerting.notifications.nav', section: 'settings', label: { ns: 'alerting-probe', key: 'notif' }, icon: Cube, to: '/settings/notifications', order: 30 }],
    }),
  }),
};
const STAGING = '00000000-0000-4000-8000-0000000000b2';
const COMPANY = '00000000-0000-4000-8000-0000000000a1';

describe('a screen without a menu entry inside the shell', () => {
  for (const [path, heading, parent] of [['/analytics', 'analytics-page', /Инциденты/], ['/dependencies', 'dependencies-page', /Сервисы/]] as const) {
    it(`${path}: its section is marked, and an environment switch keeps the page (it does not jump to Обзор)`, async () => {
      const { app } = await renderApp({ width: 1440, path, fake: { snapshot: snapshotWithRole('owner') }, boot: { loaders: withSections } });
      await screen.findByRole('heading', { level: 1, name: heading });
      const nav = screen.getByRole('navigation', { name: 'Основное меню' });
      expect(within(nav).getByRole('link', { name: parent }).getAttribute('aria-current')).toBe('page');
      act(() => { app.services.session.select(COMPANY, STAGING); });
      await waitFor(() => { expect(screen.getByRole('button', { name: /Компания и окружение: Acme, staging/ })).toBeTruthy(); });
      expect(await screen.findByRole('heading', { level: 1, name: heading })).toBeTruthy();
      expect(app.router.state.location.pathname).toBe(path);
    });
  }

  it('a settings page outside the menu keeps the settings menu with its parent marked', async () => {
    await renderApp({ width: 1440, path: '/settings/templates', fake: { snapshot: snapshotWithRole('owner') }, boot: { loaders: withSections } });
    await screen.findByRole('heading', { level: 1, name: 'templates-page' });
    const nav = screen.getByRole('navigation', { name: 'Настройки' });
    expect(within(nav).getByRole('link', { name: 'Уведомления' }).getAttribute('aria-current')).toBe('page');
  });
});
