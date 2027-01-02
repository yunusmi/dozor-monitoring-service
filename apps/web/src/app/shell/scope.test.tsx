import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeChannelHub, FakeLocks, FakeSocket, FakeVisibility } from '../api/fakes';
import { SESSION_CHANNEL, createQueryClient } from '../App';
import { setErrorSink } from '../report';
import { renderApp, snapshotWithRole, takeUnexpectedErrors, type TestApp } from '../test/helpers';
import { activeEntry } from './nav';
import type { RegisteredNav } from '../features/registry';
import { onlineManager, MutationObserver } from '@tanstack/react-query';

afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
  // a survived error is still an error: only what the flaky fixture throws on purpose may have been reported
  expect(takeUnexpectedErrors()).toEqual([]);
});
beforeEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute('data-theme');
});

const owner = snapshotWithRole('owner');

/** Every DOM state the page goes through (text), so that a flash of wrong content between two renders is visible to a test. */
function recordDom(): { texts: string[]; stop: () => void } {
  const texts: string[] = [];
  const observer = new window.MutationObserver(() => { texts.push(document.body.textContent); });
  observer.observe(document.body, { subtree: true, childList: true, characterData: true });
  return { texts, stop: () => { observer.disconnect(); } };
}

/** Opens the switcher, and returns the click that chooses `label`, so that a test can start recording right before it. */
async function opened(label: string): Promise<() => void> {
  fireEvent.click(screen.getByRole('button', { name: /Компания и окружение/ }));
  const item = (await screen.findAllByRole('menuitem')).find((i) => i.textContent?.startsWith(label) === true);
  if (item === undefined) throw new Error(`no menu item ${label}`);
  return () => { fireEvent.click(item); };
}

async function pick(label: string): Promise<void> {
  (await opened(label))();
}

// C3: the page, its entity id, its local state and its role belong to the company; the old ones must never show under the new header.
describe('switching the company', () => {
  it('leaves the page for the start, drops the entity and the unsaved input, and never shows the old entity under the new company', async () => {
    const { app } = await renderApp({ width: 1440, path: '/incidents/INC-A', fake: { snapshot: owner } });
    expect((await screen.findByTestId('entity')).textContent).toBe('INC-A');
    fireEvent.change(screen.getByLabelText('Заметка'), { target: { value: 'draft written for company A' } });
    const choose = await opened('Northwind Labs');
    const rec = recordDom();
    choose();
    await waitFor(() => { expect(app.router.state.location.pathname).toBe('/'); });
    expect(await screen.findByRole('heading', { name: 'Такой страницы нет' })).toBeTruthy();
    rec.stop();
    expect(screen.queryByTestId('entity')).toBeNull();
    expect(screen.queryByDisplayValue('draft written for company A')).toBeNull();
    // no rendered state has the new company in the header and the old entity or draft in the page
    expect(rec.texts.filter((t) => t.includes('Northwind Labs') && t.includes('INC-A'))).toEqual([]);
  });

  it('an admin page of the old company is not rendered even for one frame for the viewer of the new one', async () => {
    const { app } = await renderApp({ width: 1440, path: '/settings/members', fake: { snapshot: owner } });
    expect((await screen.findByRole('heading', { level: 1 })).textContent).toBe('Team page');
    // the settings sidebar has no switcher (G1-G4): switch through the session, as the profile menu does in the compact layouts
    const rec = recordDom();
    act(() => { app.services.session.select('00000000-0000-4000-8000-0000000000a2', null); });
    await waitFor(() => { expect(app.router.state.location.pathname).toBe('/'); });
    rec.stop();
    expect(rec.texts.filter((t) => t.includes('Team page') && t.includes('Northwind Labs'))).toEqual([]);
    expect(screen.queryByText('Team page')).toBeNull();
  });
});

describe('switching the environment', () => {
  it('an entity page of one environment is left for its section (an id belongs to one environment), local state is dropped', async () => {
    const { app } = await renderApp({ width: 1440, path: '/incidents/INC-A', fake: { snapshot: owner } });
    fireEvent.change(await screen.findByLabelText('Заметка'), { target: { value: 'typed in production' } });
    await pick('staging');
    await waitFor(() => { expect(app.router.state.location.pathname).toBe('/incidents'); });
    expect((await screen.findByRole('heading', { level: 1 })).textContent).toBe('Инциденты');
    expect(screen.queryByTestId('entity')).toBeNull();
    expect(screen.queryByDisplayValue('typed in production')).toBeNull();
  });

  it('choosing the environment that is already current changes nothing (the page is not remounted)', async () => {
    const { app } = await renderApp({ width: 1440, path: '/incidents/INC-A', fake: { snapshot: owner } });
    fireEvent.change(await screen.findByLabelText('Заметка'), { target: { value: 'keep me' } });
    act(() => { app.services.session.select('00000000-0000-4000-8000-0000000000a1', '00000000-0000-4000-8000-0000000000b1'); });
    await Promise.resolve();
    expect(screen.getByDisplayValue('keep me')).toBeTruthy();
    expect(app.router.state.location.pathname).toBe('/incidents/INC-A');
  });
});

// I8 (Q-39, Q-51): a limited env_scope fails closed in the UI.
describe('limited environment scope', () => {
  const limited = snapshotWithRole('admin', { unrestrictedScope: false });
  const unrestricted = snapshotWithRole('admin', { unrestrictedScope: true });

  it('a limited admin does not get the environments page, its menu entry or its commands; an unrestricted admin gets all three', async () => {
    await renderApp({ width: 1440, path: '/settings/members', fake: { snapshot: limited } });
    const nav = await screen.findByRole('navigation', { name: 'Настройки' });
    expect(within(nav).getByRole('link', { name: 'Участники и роли' })).toBeTruthy();
    expect(within(nav).queryByRole('link', { name: 'Окружения' })).toBeNull();
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    await screen.findByRole('combobox');
    expect(screen.queryByRole('option', { name: 'Очистить окружение' })).toBeNull();
    cleanup();

    await renderApp({ width: 1440, path: '/settings/members', fake: { snapshot: unrestricted } });
    const nav2 = await screen.findByRole('navigation', { name: 'Настройки' });
    expect(within(nav2).getByRole('link', { name: 'Окружения' })).toBeTruthy();
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    await screen.findByRole('combobox');
    expect(screen.getByRole('option', { name: 'Очистить окружение' })).toBeTruthy();
  });

  it('opening the page by its address is refused for the limited admin', async () => {
    await renderApp({ width: 1440, path: '/settings/environments', fake: { snapshot: limited } });
    expect(await screen.findByRole('heading', { name: 'Нет доступа' })).toBeTruthy();
  });
});

// I9: one broken part never takes the panel down.
describe('isolation of broken parts', () => {
  it('a feature badge that throws costs that entry its badge, is reported, and the shell stays', async () => {
    const reported: unknown[] = [];
    const previous = setErrorSink((e) => reported.push(e));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await renderApp({ width: 1440, path: '/incidents', fake: { snapshot: owner } });
      expect((await screen.findByRole('heading', { level: 1 })).textContent).toBe('Инциденты');
      const nav = screen.getByRole('navigation', { name: 'Основное меню' });
      expect(within(nav).getByRole('link', { name: 'Нестабильный' })).toBeTruthy();
      expect(within(nav).getByRole('link', { name: /Инциденты/ })).toBeTruthy();
      expect(reported.some((e) => e instanceof Error && e.message === 'badge exploded')).toBe(true);
    } finally {
      spy.mockRestore();
      setErrorSink(previous);
    }
  });

  it('an on-call answer with an invalid date shows the person without the time instead of throwing', async () => {
    await renderApp({ width: 1440, path: '/incidents', fake: { snapshot: owner, onCall: { name: 'Игорь Савин', until: 'not a date' } } });
    await waitFor(() => { expect(screen.getByText('Игорь Савин')).toBeTruthy(); });
    expect(screen.queryByText(/^до /)).toBeNull();
    expect(screen.getByRole('navigation', { name: 'Основное меню' })).toBeTruthy();
  });

  it('a failing on-call request is said to be a failure, not "nobody"', async () => {
    await renderApp({ width: 1440, path: '/incidents', fake: { snapshot: owner, onCallError: new Error('down') } });
    await waitFor(() => { expect(screen.getByText('Не удалось получить дежурного')).toBeTruthy(); });
    expect(screen.queryByText('Дежурный не определён')).toBeNull();
  });

  it('a socket constructor that throws does not unmount the app and is reported', async () => {
    const reported: unknown[] = [];
    const previous = setErrorSink((e) => reported.push(e));
    try {
      await renderApp({
        width: 1440,
        path: '/incidents',
        fake: { snapshot: owner },
        boot: { wsUrl: 'ws://x/ws', realtime: { createSocket: () => { throw new TypeError('sockets are blocked'); }, locks: undefined, createChannel: undefined, visibility: new FakeVisibility() } },
      });
      expect((await screen.findByRole('heading', { level: 1 })).textContent).toBe('Инциденты');
      expect(reported.some((e) => e instanceof TypeError && e.message === 'sockets are blocked')).toBe(true);
    } finally {
      setErrorSink(previous);
    }
  });

  it('works under React StrictMode (effects run twice): one socket stays open, none leaks', async () => {
    const sockets: FakeSocket[] = [];
    await renderApp({
      width: 1440,
      path: '/incidents',
      strictMode: true,
      fake: { snapshot: owner },
      boot: { wsUrl: 'ws://x/ws', realtime: { createSocket: (u) => { const s = new FakeSocket(u); sockets.push(s); return s; }, locks: undefined, createChannel: undefined, visibility: new FakeVisibility() } },
    });
    expect((await screen.findByRole('heading', { level: 1 })).textContent).toBe('Инциденты');
    await waitFor(() => { expect(sockets.length).toBeGreaterThan(0); });
    const alive = sockets.filter((s) => s.closedWith === undefined);
    expect(alive).toHaveLength(1);
  });
});

// I4 and C1 at the level of the whole app.
describe('live connection wired to the session', () => {
  async function withSocket(options: Partial<Parameters<typeof renderApp>[0]> = {}): Promise<{ app: TestApp; sockets: FakeSocket[] }> {
    const sockets: FakeSocket[] = [];
    const app = await renderApp({
      width: 1440,
      path: '/incidents',
      fake: { snapshot: owner },
      boot: {
        wsUrl: 'ws://x/ws',
        realtime: { createSocket: (u) => { const s = new FakeSocket(u); sockets.push(s); return s; }, locks: new FakeLocks(), createChannel: new FakeChannelHub().create, visibility: new FakeVisibility() },
      },
      ...options,
    });
    await screen.findByRole('heading', { level: 1 });
    await waitFor(() => { expect(sockets).toHaveLength(1); });
    return { app, sockets };
  }

  it('subscribes to EVERY environment of the company, not only the current one (another tab may show another)', async () => {
    const { sockets } = await withSocket();
    sockets[0]?.open();
    expect(JSON.parse(sockets[0]?.sent[0] ?? 'null')).toEqual({ type: 'subscribe', org_id: '00000000-0000-4000-8000-0000000000a1', env_ids: ['00000000-0000-4000-8000-0000000000b1', '00000000-0000-4000-8000-0000000000b2'] });
  });

  it('switching the current environment keeps the same socket (no reconnect, no lost events)', async () => {
    const { app, sockets } = await withSocket();
    sockets[0]?.open();
    act(() => { app.app.services.session.select('00000000-0000-4000-8000-0000000000a1', '00000000-0000-4000-8000-0000000000b2'); });
    await Promise.resolve();
    expect(sockets).toHaveLength(1);
    expect(sockets[0]?.closedWith).toBeUndefined();
  });

  it('a refusal (close 4403) re-probes the session instead of signing the account out', async () => {
    const { app, sockets } = await withSocket();
    sockets[0]?.open();
    const before = app.fake.loads;
    act(() => { sockets[0]?.drop(4403); });
    await waitFor(() => { expect(app.fake.loads).toBe(before + 1); });
    expect(app.app.services.session.getState().status).toBe('authenticated');
    expect(app.app.router.state.location.pathname).toBe('/incidents');
  });

  it('a refusal while the session really is gone ends at sign-in, through the probe', async () => {
    const { app, sockets } = await withSocket();
    sockets[0]?.open();
    app.fake.state.signedOut = true;
    act(() => { sockets[0]?.drop(1008); });
    await waitFor(() => { expect(app.app.router.state.location.pathname).toBe('/login'); });
  });
});

// The wiring ApiClient -> 401 -> store -> redirect, and the whole sign-in / sign-out cycle a feature uses (I6).
describe('sign-in and sign-out cycle', () => {
  const unauthenticated = (): Promise<Response> =>
    Promise.resolve(new Response(JSON.stringify({ error: { code: 'unauthenticated', message: 'no session' } }), { status: 401, headers: { 'Content-Type': 'application/json' } }));
  // The shell's own read of the open incidents (T-559 incident card, at start) is answered, so that the 401 comes from the call the
  // test makes, after it has put data in the cache; a 401 of that read itself signs out the same way.
  const unauthenticatedButShell: typeof fetch = (input) =>
    String(input instanceof Request ? input.url : input).includes('status=triggered')
      ? Promise.resolve(new Response(JSON.stringify({ items: [], next_cursor: null }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
      : unauthenticated();

  it('a 401 from any API call signs out once, clears the cache and lands on sign-in with the return address; signing in goes back; signing out clears again', async () => {
    const { app, fake } = await renderApp({ width: 1440, path: '/incidents', fake: { snapshot: owner }, boot: { fetch: unauthenticatedButShell } });
    expect((await screen.findByRole('heading', { level: 1 })).textContent).toBe('Инциденты');
    app.queryClient.setQueryData(['dozor', '00000000-0000-4000-8000-0000000000a1', 'all', 'incidents'], { secret: 1 });
    await act(async () => { await app.services.api.request({ path: '/incidents', parse: (r) => r }).catch(() => undefined); });
    await waitFor(() => { expect(app.router.state.location.pathname).toBe('/login'); });
    expect(new URLSearchParams(app.router.state.location.searchStr).get('next')).toBe('/incidents');
    expect(app.queryClient.getQueryData(['dozor', '00000000-0000-4000-8000-0000000000a1', 'all', 'incidents'])).toBeUndefined();

    // the user signs in: the (fake) server now knows the session; the page tells the panel and follows the return address
    fake.state.signedOut = false;
    fireEvent.click(await screen.findByRole('button', { name: 'Войти' }));
    await waitFor(() => { expect(app.router.state.location.pathname).toBe('/incidents'); });
    expect(app.services.session.getState().status).toBe('authenticated');
    expect((await screen.findByRole('heading', { level: 1 })).textContent).toBe('Инциденты');
    expect(screen.getByRole('navigation', { name: 'Основное меню' })).toBeTruthy();

    // sign out from a page of the shell
    app.queryClient.setQueryData(['dozor', '00000000-0000-4000-8000-0000000000a1', 'all', 'incidents'], { secret: 2 });
    fake.state.signedOut = true;
    fireEvent.click(within(screen.getByRole('navigation', { name: 'Основное меню' })).getByRole('link', { name: 'Отчёты' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Выйти' }));
    await waitFor(() => { expect(app.router.state.location.pathname).toBe('/login'); });
    expect(app.queryClient.getQueryData(['dozor', '00000000-0000-4000-8000-0000000000a1', 'all', 'incidents'])).toBeUndefined();
    expect(app.services.session.getState().status).toBe('signed-out');
  });

  it('signing out stops the live connection', async () => {
    const sockets: FakeSocket[] = [];
    const { app } = await renderApp({
      width: 1440, path: '/incidents', fake: { snapshot: owner },
      boot: { wsUrl: 'ws://x/ws', realtime: { createSocket: (u) => { const s = new FakeSocket(u); sockets.push(s); return s; }, locks: undefined, createChannel: undefined, visibility: new FakeVisibility() } },
    });
    await waitFor(() => { expect(sockets).toHaveLength(1); });
    act(() => { app.services.session.markSignedOut(); });
    await waitFor(() => { expect(sockets[0]?.closedWith).toBe(1000); });
  });

  it('a route of the bare layout that needs a session sends a signed-out user to sign-in, and a failed bootstrap shows a retry, not "no access"', async () => {
    const { app } = await renderApp({ width: 1440, path: '/welcome', fake: { signedOut: true } });
    expect((await screen.findByRole('heading', { level: 1 })).textContent).toBe('Вход');
    expect(new URLSearchParams(app.router.state.location.searchStr).get('next')).toBe('/welcome');
    cleanup();
    const previous = setErrorSink(() => undefined);
    await renderApp({ width: 1440, path: '/welcome', fake: { error: new Error('down') } });
    expect(await screen.findByRole('heading', { name: 'Что-то сломалось у нас' })).toBeTruthy();
    expect(screen.queryByText('Нет доступа')).toBeNull();
    setErrorSink(previous);
  });
});

// I5: another account in this browser, in this tab or in another one.
describe('account changes', () => {
  const bob = { ...owner, user: { ...owner.user, id: 'u-2', email: 'bob@acme.test', name: 'Боб' } };

  it('a different user after a re-probe starts with an empty cache; the same user keeps it', async () => {
    const { app, fake } = await renderApp({ width: 1440, path: '/incidents', fake: { snapshot: owner } });
    await screen.findByRole('heading', { level: 1 });
    app.queryClient.setQueryData(['dozor', '00000000-0000-4000-8000-0000000000a1', 'all', 'incidents'], { owner: 'alice' });
    await act(async () => { await app.services.session.load(); });
    expect(app.queryClient.getQueryData(['dozor', '00000000-0000-4000-8000-0000000000a1', 'all', 'incidents'])).toEqual({ owner: 'alice' });
    fake.state.snapshot = bob;
    await act(async () => { await app.services.session.load(); });
    expect(app.queryClient.getQueryData(['dozor', '00000000-0000-4000-8000-0000000000a1', 'all', 'incidents'])).toBeUndefined();
  });

  it('another tab announces a changed account: this tab re-probes; it announces its own changes too', async () => {
    const hub = new FakeChannelHub();
    const { app, fake } = await renderApp({ width: 1440, path: '/incidents', fake: { snapshot: owner }, boot: { createChannel: hub.create } });
    await screen.findByRole('heading', { level: 1 });
    const heard: unknown[] = [];
    const other = hub.create(SESSION_CHANNEL);
    other.onmessage = (e) => heard.push(e.data);
    const before = fake.loads;
    other.postMessage({ kind: 'session', userId: 'u-2' });
    await waitFor(() => { expect(fake.loads).toBe(before + 1); });
    // a message that says nothing new does not cause a probe
    other.postMessage({ kind: 'session', userId: '00000000-0000-4000-8000-0000000000c1' });
    await Promise.resolve();
    expect(fake.loads).toBe(before + 1);
    act(() => { app.services.session.markSignedOut(); });
    await waitFor(() => { expect(heard).toContainEqual({ kind: 'session', userId: null }); });
  });

  it('coming back to the tab after a while re-probes the session; a recent probe is not repeated', async () => {
    const { app, fake } = await renderApp({ width: 1440, path: '/incidents', fake: { snapshot: owner } });
    await screen.findByRole('heading', { level: 1 });
    const before = fake.loads;
    window.dispatchEvent(new Event('focus'));
    await Promise.resolve();
    expect(fake.loads).toBe(before);
    app.services.session.lastLoadedAt = Date.now() - 31_000;
    window.dispatchEvent(new Event('focus'));
    await waitFor(() => { expect(fake.loads).toBe(before + 1); });
  });
});

// I10 and I12
describe('blocked storage and offline mutations', () => {
  it('when merely touching localStorage throws (site data blocked) the app still starts', async () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, get: () => { throw new DOMException('denied', 'SecurityError'); } });
    try {
      await renderApp({ width: 1440, path: '/incidents', fake: { snapshot: owner } });
      expect((await screen.findByRole('heading', { level: 1 })).textContent).toBe('Инциденты');
    } finally {
      if (original) Object.defineProperty(globalThis, 'localStorage', original);
    }
  });

  it('a mutation pressed offline runs (and fails) at once; it is not queued to fire an hour later', async () => {
    const qc = createQueryClient();
    onlineManager.setOnline(false);
    const fn = vi.fn(() => Promise.reject(new Error('Failed to fetch')));
    const observer = new MutationObserver(qc, { mutationFn: fn });
    await observer.mutate(undefined).catch(() => undefined);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(observer.getCurrentResult().status).toBe('error');
    expect(qc.getDefaultOptions().mutations).toMatchObject({ retry: false, networkMode: 'always' });
  });
});

// C4: the menu of the icon rail used to open off-screen. The geometry was checked in a real browser (screenshots in the report);
// this pins the rule that makes it so, including the specificity that beats the kit's `.dz-menu[data-align="end"]`.
describe('the profile menu of the icon rail', () => {
  it('is placed to the right of the rail, from the bottom, by a rule that beats the kit alignment', () => {
    const css = readFileSync(join(process.cwd(), 'src/app/app.css'), 'utf8');
    expect(css).toMatch(/\.app-rail \.dz-menu-wrap \.dz-menu \{ position: fixed; left: 72px; right: auto; top: auto; bottom: 12px; \}/);
    expect(css).toMatch(/\.app-rail \{[^}]*z-index: 30/);
    const kit = readFileSync(join(process.cwd(), '../../packages/ui/src/menu/menu.css'), 'utf8');
    // the kit rule has two classes' worth of specificity (class + attribute); ours has three
    expect(kit).toMatch(/\.dz-menu\[data-align="end"\] \{ left: auto; right: 0; \}/);
  });
});

describe('navigation details', () => {
  it('on an equal path the settings entry wins, so the sidebar switches to the settings menu', () => {
    const e = (id: string, section: 'product' | 'settings', to: string) => ({ id, section, to }) as unknown as RegisteredNav;
    const entries = [e('p', 'product', '/settings'), e('s', 'settings', '/settings')];
    expect(activeEntry(entries, '/settings')?.id).toBe('s');
    expect(activeEntry([...entries].reverse(), '/settings')?.id).toBe('s');
    expect(activeEntry([e('a', 'product', '/'), e('b', 'product', '/services')], '/services/x')?.id).toBe('b');
    expect(activeEntry([e('a', 'product', '/')], '/nowhere')).toBeNull();
  });

  it('the drawer names its navigation "Настройки" when showing the section picker', async () => {
    await renderApp({ width: 390, path: '/incidents', fake: { snapshot: owner } });
    fireEvent.click(await screen.findByRole('button', { name: 'Открыть меню' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Настройки' }));
    expect(within(dialog).getByRole('navigation', { name: 'Настройки' })).toBeTruthy();
    expect(within(dialog).queryByRole('navigation', { name: 'Основное меню' })).toBeNull();
  });

  it('Ctrl+K does not open the palette over the open drawer, and a palette closed with Ctrl+K opens empty next time', async () => {
    await renderApp({ width: 390, path: '/incidents', fake: { snapshot: owner } });
    await screen.findByRole('heading', { level: 1 });
    fireEvent.click(screen.getByRole('button', { name: 'Открыть меню' }));
    await screen.findByRole('dialog');
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    expect(screen.queryByRole('combobox')).toBeNull();
    cleanup();

    await renderApp({ width: 1440, path: '/incidents', fake: { snapshot: owner } });
    await screen.findByRole('heading', { level: 1 });
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    const input = await screen.findByRole('combobox');
    fireEvent.change(input, { target: { value: 'авария' } });
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    await waitFor(() => { expect(screen.queryByRole('combobox')).toBeNull(); });
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    expect(await screen.findByDisplayValue('')).toBeTruthy();
    expect(screen.queryByDisplayValue('авария')).toBeNull();
  });

  it('the active palette option is scrolled into view when the arrows move it', async () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    await renderApp({ width: 1440, path: '/incidents', fake: { snapshot: owner } });
    await screen.findByRole('heading', { level: 1 });
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    const input = await screen.findByRole('combobox');
    scroll.mockClear();
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(scroll).toHaveBeenCalledWith({ block: 'nearest' });
  });

  // R2-6: above 768px the incident actions are where the page renders them; under 768px they are the sticky bar
  it('the incident actions are inline above 768px and in the sticky bar under it, and follow a resize', async () => {
    const { viewport } = await renderApp({ width: 1440, path: '/incidents', fake: { snapshot: owner } });
    const wide = await screen.findByRole('group', { name: 'Действия с инцидентом' });
    expect(wide.closest('main')).not.toBeNull();
    act(() => { viewport.set(390); });
    const narrow = screen.getByRole('group', { name: 'Действия с инцидентом' });
    expect(narrow.closest('.app-bottom-slot')).not.toBeNull();
    expect(narrow.closest('main')).toBeNull();
    act(() => { viewport.set(1440); });
    expect(screen.getByRole('group', { name: 'Действия с инцидентом' }).closest('main')).not.toBeNull();
  });

  it('the production build cannot contain the fake session: main.tsx gates it on DEV', () => {
    const main = readFileSync(join(process.cwd(), 'src/main.tsx'), 'utf8');
    expect(main).toMatch(/const demo = import\.meta\.env\.DEV && import\.meta\.env\.MODE === 'demo'/);
    expect(main).toMatch(/const fake = import\.meta\.env\.DEV && \(demo \|\| import\.meta\.env\.VITE_DOZOR_FAKE_SESSION === 'true'\)/);
    // the stylesheet of the app comes after everything that pulls in the kit's CSS (R2-7)
    expect(main.indexOf("import './app/app.css'")).toBeGreaterThan(main.indexOf("from './app/boot'"));
    expect(main.indexOf("import './app/app.css'")).toBeGreaterThan(main.indexOf("from './app/discover'"));
  });
});
