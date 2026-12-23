import { can } from '@dozor/core/config';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { featureLoaders } from '../../app/discover';
import type { RouteAccess } from '../../app/features/contract';
import { validateFeature } from '../../app/features/registry';
import { appMessages } from '../../app/i18n/app-messages';
import { hasRole, ROLES } from '../../app/session/types';
import { readPreset } from '../maintenance/preset';
import { renderApp, snapshotWithRole, takeUnexpectedErrors } from '../../app/test/helpers';
import { offeredActions } from './actions';
import { createFakeSearchSource, SAMPLE_HITS } from './fake';
import { SearchBox } from './SearchBox';
import { SEARCH_LIMIT, createHttpSearchSource, hitPath, parseSearchResponse, type SearchHit } from './source';
import { probe, probeLoaders, renderProbe } from './probe.test-utils';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  expect(takeUnexpectedErrors()).toEqual([]);
});
beforeEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute('data-theme');
});

const OWNER = { role: 'owner' } as const;

async function mountBox(role = OWNER as { role: string; unrestrictedScope?: boolean; locale?: 'ru' | 'en' }, source = createFakeSearchSource(SAMPLE_HITS), props: { onEscape?: () => void } = {}) {
  const app = await renderProbe(<SearchBox source={source} debounceMs={0} {...props} />, role);
  const input = await screen.findByRole<HTMLInputElement>('combobox', { name: role.locale === 'en' ? 'What are you looking for' : 'Что вы ищете' });
  return { app, input, source };
}

function live(): HTMLElement {
  const el = document.querySelector<HTMLElement>('.search-status[role="status"]');
  if (el === null) throw new Error('no live region');
  return el;
}

function type(input: HTMLInputElement, value: string): void {
  fireEvent.change(input, { target: { value } });
}

describe('keyboard control', () => {
  it('everything works from the field: arrows move the active option, the focus never leaves the field, Enter opens', async () => {
    const { app, input } = await mountBox();
    input.focus();
    type(input, 'gateway');
    const options = await screen.findAllByRole('option');
    // gateway x2, INC-147 does not contain "gateway" at the start but does contain it: 3 hits, plus the actions of the top service
    expect(options.length).toBeGreaterThanOrEqual(3);
    expect(input.getAttribute('aria-activedescendant')).toBe(options[0]?.id);
    expect(options[0]?.getAttribute('aria-selected')).toBe('true');

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.getAttribute('aria-activedescendant')).toBe(options[1]?.id);
    expect(options[1]?.getAttribute('aria-selected')).toBe('true');
    expect(options[0]?.getAttribute('aria-selected')).toBe('false');
    expect(document.activeElement).toBe(input);

    fireEvent.keyDown(input, { key: 'ArrowUp' });
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    // wraps to the last option
    expect(input.getAttribute('aria-activedescendant')).toBe(options[options.length - 1]?.id);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.getAttribute('aria-activedescendant')).toBe(options[0]?.id);

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => { expect(app.app.router.state.location.pathname).toBe('/services/s-gw-stage'); });
  });

  it('Enter with nothing typed does nothing (no row, no navigation)', async () => {
    const { app, input } = await mountBox();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(app.app.router.state.location.pathname).toBe('/probe');
  });

  it('Escape clears a filled field first, and only an empty field passes Escape on', async () => {
    const onEscape = vi.fn();
    const { input } = await mountBox(OWNER, createFakeSearchSource(SAMPLE_HITS), { onEscape });
    type(input, 'gateway');
    await screen.findAllByRole('option');
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input.value).toBe('');
    expect(onEscape).not.toHaveBeenCalled();
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(onEscape).toHaveBeenCalledTimes(1);
  });

  it('is a combobox with a listbox of named groups; options live inside groups (the structure a screen reader needs)', async () => {
    const { input } = await mountBox();
    type(input, 'gateway');
    await screen.findAllByRole('option');
    expect(input.getAttribute('aria-autocomplete')).toBe('list');
    expect(input.getAttribute('aria-expanded')).toBe('true');
    const list = screen.getByRole('listbox', { name: 'Результаты поиска' });
    expect(input.getAttribute('aria-controls')).toBe(list.id);
    const services = within(list).getByRole('group', { name: 'Сервисы' });
    expect(within(services).getAllByRole('option')).toHaveLength(2);
    expect(within(list).getByRole('group', { name: 'Инциденты' })).toBeTruthy();
    expect(within(list).getByRole('group', { name: 'Действия' })).toBeTruthy();
  });

  it('the page puts the focus into the field on arrival and the field is the first stop of the content', async () => {
    const app = await renderProbe(null, OWNER, { path: '/search', boot: { fetch: () => Promise.resolve(new Response(JSON.stringify({ items: [] }))) } });
    const input = await screen.findByRole('combobox', { name: 'Что вы ищете' });
    expect(app.app.router.state.location.pathname).toBe('/search');
    expect(document.activeElement).toBe(input);
  });

  it('a mouse click chooses a row without taking the focus out of the field', async () => {
    const { app, input } = await mountBox();
    input.focus();
    type(input, 'gateway');
    const option = (await screen.findAllByRole('option'))[2];
    if (option === undefined) throw new Error('no third option');
    const down = fireEvent.mouseDown(option);
    // mousedown is cancelled, so the browser does not move the focus
    expect(down).toBe(false);
    fireEvent.click(option);
    await waitFor(() => { expect(app.app.router.state.location.pathname).toBe('/incidents/INC-147'); });
  });
});

describe('announcements (live region) and the three states', () => {
  it('idle: says how to use the field; found: announces the count with the right plural; nothing: says what was asked', async () => {
    const { input } = await mountBox();
    const status = live();
    expect(status.textContent).toContain('Escape');
    type(input, 'gateway');
    await waitFor(() => { expect(live().textContent).toMatch(/^Найдено \d+ результат/); });
    type(input, 'zzz');
    await waitFor(() => { expect(live().textContent).toBe('Ничего не нашлось по запросу «zzz»'); });
    expect(screen.getByText(/поиск идёт только в выбранном/)).toBeTruthy();
    expect(screen.queryAllByRole('option')).toHaveLength(0);
  });

  it('loading: says "searching" until the answer comes', async () => {
    const { input } = await mountBox(OWNER, createFakeSearchSource(SAMPLE_HITS, { delayMs: 30 }));
    type(input, 'gateway');
    await waitFor(() => { expect(live().textContent).toBe('Ищем…'); });
    await waitFor(() => { expect(live().textContent).toMatch(/Найдено/); });
  });

  it('error: an alert with a retry that asks again and recovers; the field stays usable', async () => {
    let failing = true;
    const source = createFakeSearchSource(SAMPLE_HITS, { fail: () => (failing ? new Error('boom') : null) });
    const { input } = await mountBox(OWNER, source);
    input.focus();
    type(input, 'gateway');
    const alert = await screen.findByRole('alert', {}, { timeout: 4000 });
    expect(alert.textContent).toContain('Поиск не сработал');
    failing = false;
    fireEvent.click(within(alert).getByRole('button', { name: 'Повторить' }));
    await waitFor(() => { expect(screen.queryByRole('alert')).toBeNull(); });
    expect((await screen.findAllByRole('option')).length).toBeGreaterThan(0);
    expect(document.activeElement).toBe(input);
  });

  it('English: labels, group titles and the count', async () => {
    const { input } = await mountBox({ role: 'owner', locale: 'en' });
    expect(input.getAttribute('aria-label')).toBe('What are you looking for');
    type(input, 'gateway');
    await screen.findAllByRole('option');
    expect(screen.getByRole('group', { name: 'Services' })).toBeTruthy();
    expect(live().textContent).toMatch(/results found$/);
  });
});

describe('X7: nothing found', () => {
  const emptyOf = async (name: string) => {
    const section = (await screen.findByRole('heading', { level: 2, name })).closest('section');
    if (section === null) throw new Error('no empty state');
    return section;
  };

  it('the title of the mockup and a true hint, with NO cross-environment "reset the filters" (a hit cannot carry its environment yet, Q-46)', async () => {
    const source = createFakeSearchSource([]);
    const { input } = await mountBox(OWNER, source);
    type(input, 'billing');
    const empty = await emptyOf('Ничего не нашлось');
    expect(empty.textContent).toContain('Попробуйте другое название или проверьте окружение: поиск идёт только в выбранном.');
    expect(within(empty).queryByRole('button')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Сбросить фильтры' })).toBeNull();
    // every request stays in the chosen environment
    expect(source.calls.length).toBeGreaterThan(0);
    expect(source.calls.every((c) => c.envId !== null)).toBe(true);
  });

  it('no X7 while searching, on a failure, or with results', async () => {
    const { input } = await mountBox(OWNER, createFakeSearchSource(SAMPLE_HITS, { delayMs: 30 }));
    type(input, 'zzz');
    expect(screen.queryByRole('heading', { level: 2 })).toBeNull();
    await emptyOf('Ничего не нашлось');
    type(input, 'gateway');
    await waitFor(() => { expect(live().textContent).toMatch(/Найдено/); });
    expect(screen.queryByRole('heading', { level: 2, name: 'Ничего не нашлось' })).toBeNull();
    cleanup();
    const failing = await mountBox(OWNER, createFakeSearchSource([], { fail: () => new Error('down') }));
    type(failing.input, 'zzz');
    expect(await screen.findByText('Поиск не сработал')).toBeTruthy();
    expect(screen.queryByRole('heading', { level: 2, name: 'Ничего не нашлось' })).toBeNull();
  });

  it('in English', async () => {
    const { input } = await mountBox({ role: 'owner', locale: 'en' }, createFakeSearchSource([]));
    type(input, 'zzz');
    const empty = await emptyOf('Nothing found');
    expect(empty.textContent).toContain('Try another name, or check the environment: search covers the selected one only.');
    expect(within(empty).queryByRole('button')).toBeNull();
  });
});

describe('role-aware actions', () => {
  it('a viewer is offered no action that changes things; an engineer is', async () => {
    const viewer = await mountBox({ role: 'viewer' });
    type(viewer.input, 'gateway');
    await screen.findAllByRole('option');
    expect(screen.queryByRole('option', { name: /Добавить проверку/ })).toBeNull();
    expect(screen.queryByRole('option', { name: /Тишина/ })).toBeNull();
    cleanup();

    const engineer = await mountBox({ role: 'engineer' });
    type(engineer.input, 'gateway');
    expect(await screen.findByRole('option', { name: /Добавить проверку в gateway/ })).toBeTruthy();
    expect(screen.getByRole('option', { name: /Тишина для gateway на 1 час/ })).toBeTruthy();
  });

  it('choosing an action opens its screen; the server decides again there (the search itself never writes)', async () => {
    const { app, input } = await mountBox({ role: 'engineer' });
    type(input, 'gateway');
    const option = await screen.findByRole('option', { name: /Тишина для gateway/ });
    fireEvent.click(option);
    await waitFor(() => { expect(app.app.router.state.location.pathname).toBe('/maintenance'); });
    expect(app.app.router.state.location.search).toEqual({ service: 's-gw-prod', hours: 1 });
    // T-409: the hours go into the address as a plain number, never quoted (hours=%221%22)
    expect(app.app.router.state.location.searchStr).toBe('?service=s-gw-prod&hours=1');
  });

  it('offeredActions: deny by default for an unknown role, nothing without a service for the contextual ones', () => {
    const service = SAMPLE_HITS[0] ?? null;
    expect(offeredActions({ role: 'something-new', unrestrictedScope: true }, service)).toEqual([]);
    expect(offeredActions({ role: undefined, unrestrictedScope: true }, service)).toEqual([]);
    expect(offeredActions({ role: 'viewer', unrestrictedScope: true }, service).map((a) => a.id)).toEqual(['history', 'schedules']);
    expect(offeredActions({ role: 'engineer', unrestrictedScope: false }, null).map((a) => a.id)).toEqual(['add-service', 'history', 'schedules']);
    // Q-51: a member with a limited scope may not change maintenance windows (silence), the rest stays
    expect(offeredActions({ role: 'engineer', unrestrictedScope: false }, service).map((a) => a.id)).toEqual(['add-check:s-gw-prod', 'add-service', 'history', 'schedules']);
    expect(offeredActions({ role: 'owner', unrestrictedScope: true }, service).map((a) => a.id)).toEqual(['add-check:s-gw-prod', 'silence:s-gw-prod', 'add-service', 'history', 'schedules']);
  });
});

describe('the search API (assumed shape, Q-46)', () => {
  it('the page asks GET /search with q, env and limit and shows the answer', async () => {
    const calls: string[] = [];
    const fetchFake = (url: string | URL | Request): Promise<Response> => {
      calls.push(typeof url === 'string' ? url : url instanceof URL ? url.href : url.url);
      return Promise.resolve(new Response(JSON.stringify({ items: [{ type: 'service', id: 'x1', title: 'gate-x', hint: 'production' }] }), { status: 200 }));
    };
    await renderProbe(null, OWNER, { path: '/search', boot: { fetch: fetchFake } });
    const input = await screen.findByRole<HTMLInputElement>('combobox', { name: 'Что вы ищете' });
    type(input, 'gate');
    await screen.findAllByRole('option', { name: /gate-x/ }, { timeout: 3000 });
    const url = calls.find((c) => c.includes('/search'));
    expect(url).toBe('/api/v1/search?q=gate&env=00000000-0000-4000-8000-0000000000b1&limit=20');
  });

  it('parseSearchResponse drops rows of an unknown type or without id/title, and rejects a body without items', () => {
    const hits = parseSearchResponse({ items: [{ type: 'service', id: 'a', title: 'A' }, { type: 'dragon', id: 'b', title: 'B' }, { type: 'incident', id: '', title: 'C' }, 7, { type: 'check', id: 'd', title: 'D', hint: '' }] });
    expect(hits.map((h) => [h.kind, h.id, h.hint])).toEqual([['service', 'a', null], ['check', 'd', null]]);
    expect(() => parseSearchResponse({})).toThrow();
    expect(() => parseSearchResponse(null)).toThrow();
  });

  it('parseSearchResponse stops reading at SEARCH_LIMIT rows', () => {
    const items: unknown[] = Array.from({ length: 1000 }, (_, i) => ({ type: 'service', id: `s${i}`, title: `S${i}` }));
    // a row past the limit that must never be looked at
    Object.defineProperty(items, SEARCH_LIMIT, { get: () => { throw new Error('read past the limit'); } });
    expect(parseSearchResponse({ items })).toHaveLength(SEARCH_LIMIT);
  });

  it('hitPath encodes the id', () => {
    expect(hitPath({ kind: 'incident', id: 'INC 1/2', title: 't', hint: null })).toBe('/incidents/INC%201%2F2');
  });

  it('the fake and the http source have the same type (the page takes either)', () => {
    const fake = createFakeSearchSource([]);
    const http = createHttpSearchSource({ request: () => Promise.resolve({ items: [] }) } as never);
    expect(typeof fake.search).toBe(typeof http.search);
  });
});

describe('the palette entry', () => {
  it('the feature adds a command that leads to /search', async () => {
    const { app } = await mountBox();
    const command = app.app.registry.commands.find((c) => c.id === 'search.open');
    expect(command?.action).toEqual({ kind: 'navigate', to: '/search' });
  });

  it('Ctrl+K, typing the command and Enter really opens /search', async () => {
    const { app } = await mountBox();
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    const palette = await screen.findByRole('dialog');
    const field = within(palette).getByRole('combobox');
    fireEvent.change(field, { target: { value: 'Искать по сервисам' } });
    await within(palette).findByRole('option', { name: 'Искать по сервисам и инцидентам' });
    fireEvent.keyDown(field, { key: 'Enter' });
    await waitFor(() => { expect(app.app.router.state.location.pathname).toBe('/search'); });
  });
});

describe('order, staleness, ids, Escape and the hint (review round 1)', () => {
  const MIXED: readonly SearchHit[] = [
    { kind: 'incident', id: 'INC-1', title: 'gateway incident', hint: null },
    { kind: 'service', id: 's-1', title: 'gateway service', hint: null },
  ];

  it('the keyboard walks the list in the SHOWN (grouped) order: a reply [incident, service] opens the service first', async () => {
    const { app, input } = await mountBox({ role: 'viewer' }, createFakeSearchSource(MIXED));
    type(input, 'gateway');
    const options = await screen.findAllByRole('option');
    expect(options.slice(0, 2).map((o) => o.textContent)).toEqual(['gateway service', 'gateway incident']);
    expect(options[0]?.getAttribute('aria-selected')).toBe('true');
    expect(input.getAttribute('aria-activedescendant')).toBe(options[0]?.id);
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => { expect(app.app.router.state.location.pathname).toBe('/services/s-1'); });
  });

  it('Enter ignores rows of the previous query while a new one is loading', async () => {
    const source = createFakeSearchSource(SAMPLE_HITS, { delayMs: 40 });
    const { app, input } = await mountBox(OWNER, source);
    type(input, 'gateway');
    await waitFor(() => { expect(live().textContent).toMatch(/Найдено/); });
    type(input, 'gatewa');
    await waitFor(() => { expect(screen.getByRole('listbox').getAttribute('aria-busy')).toBe('true'); });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(app.app.router.state.location.pathname).toBe('/probe');
    await waitFor(() => { expect(screen.getByRole('listbox').getAttribute('aria-busy')).toBeNull(); });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => { expect(app.app.router.state.location.pathname).toBe('/services/s-gw-prod'); });
  });

  it('a mouse click on a row of the previous query does nothing while a new one is loading, like Enter', async () => {
    const source = createFakeSearchSource(SAMPLE_HITS, { delayMs: 40 });
    const { app, input } = await mountBox(OWNER, source);
    type(input, 'gateway');
    await waitFor(() => { expect(live().textContent).toMatch(/Найдено/); });
    type(input, 'gatewa');
    await waitFor(() => { expect(screen.getByRole('listbox').getAttribute('aria-busy')).toBe('true'); });
    fireEvent.click(screen.getAllByRole('option')[0] as HTMLElement);
    expect(app.app.router.state.location.pathname).toBe('/probe');
    await waitFor(() => { expect(screen.getByRole('listbox').getAttribute('aria-busy')).toBeNull(); });
    fireEvent.click(screen.getAllByRole('option')[0] as HTMLElement);
    await waitFor(() => { expect(app.app.router.state.location.pathname).toBe('/services/s-gw-prod'); });
  });

  it('duplicate and odd server ids still give unique option ids that aria-activedescendant can point at', async () => {
    const odd: readonly SearchHit[] = [
      { kind: 'service', id: 'a b', title: 'gw one', hint: null },
      { kind: 'service', id: 'a b', title: 'gw two', hint: null },
      { kind: 'incident', id: 'a b', title: 'gw three', hint: null },
    ];
    const { input } = await mountBox({ role: 'viewer' }, createFakeSearchSource(odd));
    type(input, 'gw');
    const options = await screen.findAllByRole('option');
    const ids = options.map((o) => o.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(/\s/.test(id)).toBe(false);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(document.getElementById(input.getAttribute('aria-activedescendant') ?? '')?.textContent).toBe('gw two');
  });

  it('Escape on an empty field of the page leaves for the overview when there is no in-app history', async () => {
    const app = await renderProbe(null, OWNER, { path: '/search', boot: { fetch: () => Promise.resolve(new Response(JSON.stringify({ items: [] }))) } });
    const input = await screen.findByRole('combobox', { name: 'Что вы ищете' });
    fireEvent.keyDown(input, { key: 'Escape' });
    await waitFor(() => { expect(app.app.router.state.location.pathname).toBe('/'); });
  });

  it('the "nothing found" hint is about the selected environment, or about all of them when none is selected', async () => {
    const withEnv = await mountBox();
    type(withEnv.input, 'zzz');
    expect(await screen.findByText(/поиск идёт только в выбранном/)).toBeTruthy();
    cleanup();
    const snapshot = snapshotWithRole('owner', { environments: [] });
    probe.node = <SearchBox source={createFakeSearchSource([])} debounceMs={0} />;
    await renderApp({ path: '/probe', fake: { snapshot }, boot: { loaders: probeLoaders } });
    const input = await screen.findByRole<HTMLInputElement>('combobox', { name: 'Что вы ищете' });
    type(input, 'zzz');
    expect(await screen.findByText(/по всем окружениям, которые вам доступны/)).toBeTruthy();
  });
});

// T-377 (from T-375): the palette led to `/incidents/history` (matched by `/incidents/$incidentId`: "no such incident") and to
// `/schedules` (nobody registers it). The targets are checked against the REAL feature set, loaded by the app's own discovery, as
// exact paths (a route with a parameter does not count) that every member offered the action may open.
describe('palette actions lead to registered routes', () => {
  async function realRoutes(): Promise<{ path: string; access: RouteAccess }[]> {
    const out: { path: string; access: RouteAccess }[] = [];
    for (const [file, load] of Object.entries(featureLoaders)) {
      const dir = /\/features\/([^/]+)\/feature\.ts$/.exec(file)?.[1] ?? file;
      const { feature } = validateFeature(dir, await load(), appMessages);
      for (const r of feature?.routes ?? []) out.push({ path: r.path, access: r.access });
    }
    return out;
  }

  it('history opens the incidents page and schedules the on-call page, for a viewer too', async () => {
    const routes = await realRoutes();
    // not vacuous: the routes are there, the old targets are not
    expect(routes.map((r) => r.path)).toEqual(expect.arrayContaining(['/incidents', '/oncall', '/incidents/$incidentId']));
    for (const dead of ['/incidents/history', '/schedules']) expect(routes.some((r) => r.path === dead), dead).toBe(false);

    const byId = new Map(offeredActions({ role: 'viewer', unrestrictedScope: false }, null).map((a) => [a.id, a.target]));
    expect(byId.get('history')).toEqual({ to: '/incidents' });
    expect(byId.get('schedules')).toEqual({ to: '/oncall' });
    for (const id of ['history', 'schedules']) {
      const to = byId.get(id)?.to;
      const route = routes.find((r) => r.path === to);
      expect(route, `${id}: ${to ?? '?'} is not a route`).toBeDefined();
      const access = route?.access;
      // the actions are offered from the viewer up, also to a member limited to some environments
      const opens = access === undefined || access.kind !== 'role' || (hasRole('viewer', access.minRole) && access.unrestrictedScope !== true);
      expect(opens, `${id}: ${to ?? '?'} is closed to a viewer`).toBe(true);
    }
  });

  // T-409: every target of every action, for every role, scope and service, is a route of the real feature set that this member may
  // open. A `$param` segment matches only the (encoded) id of the service the action was built for, so a word such as `history` never
  // passes as an id of `/incidents/$incidentId`. Query parameters are allowed only where a route reads them (the silence preset).
  it('ALL action targets are registered routes the member may open; only the silence action carries query parameters', async () => {
    const routes = await realRoutes();
    const service: SearchHit = { kind: 'service', id: 'svc/ü 1', title: 'gateway', hint: '' };
    const encoded = encodeURIComponent(service.id);
    const matches = (pattern: string, to: string): boolean => {
      const want = pattern.split('/');
      const got = to.split('/');
      return want.length === got.length && want.every((seg, i) => (seg.startsWith('$') ? got[i] === encoded : seg === got[i]));
    };
    const seen = new Set<string>();
    for (const role of ROLES) {
      for (const unrestrictedScope of [true, false]) {
        for (const top of [service, null]) {
          for (const action of offeredActions({ role, unrestrictedScope }, top)) {
            const label = `${action.id} (${role}, unrestricted ${String(unrestrictedScope)})`;
            seen.add(action.id.split(':')[0] ?? action.id);
            const { to, search } = action.target;
            expect(to.startsWith('/') && !/[?#]/.test(to), `${label}: ${to}`).toBe(true);
            const found = routes.filter((r) => matches(r.path, to));
            expect(found, `${label}: ${to} is not exactly one route`).toHaveLength(1);
            const access = found[0]?.access;
            const opens = access === undefined || access.kind !== 'role' || (hasRole(role, access.minRole) && (access.unrestrictedScope !== true || unrestrictedScope));
            expect(opens, `${label}: ${to} is closed to this member`).toBe(true);
            if (action.id.startsWith('silence:')) {
              expect(action.target).toEqual({ to: '/maintenance', search: { service: service.id, hours: 1 } });
              // the maintenance page accepts exactly this preset
              expect(readPreset(search)).toEqual({ serviceId: service.id, hours: 1 });
            } else {
              expect(search, `${label} passes query parameters no route reads`).toBeUndefined();
            }
          }
        }
      }
    }
    // not vacuous: every action was looked at
    expect([...seen].sort()).toEqual(['add-check', 'add-service', 'history', 'schedules', 'silence']);
  });

  it('the silence action is offered exactly to the members who may plan maintenance (rbac maintenance.manage)', () => {
    const service = SAMPLE_HITS[0] ?? null;
    for (const role of [...ROLES, 'something-new', undefined]) {
      for (const unrestrictedScope of [true, false]) {
        const offered = offeredActions({ role, unrestrictedScope }, service).some((a) => a.id.startsWith('silence:'));
        const may = role !== undefined && can({ role, envScope: unrestrictedScope ? null : [] }, 'maintenance.manage');
        expect(offered, `${String(role)}, unrestricted ${String(unrestrictedScope)}`).toBe(may);
      }
    }
    // not vacuous: both answers occur
    expect(offeredActions({ role: 'engineer', unrestrictedScope: true }, service).some((a) => a.id.startsWith('silence:'))).toBe(true);
    expect(offeredActions({ role: 'owner', unrestrictedScope: false }, service).some((a) => a.id.startsWith('silence:'))).toBe(false);
  });
});
