import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_SUBSCRIBED_ENVS } from '../api/contracts';
import { FakeLocks, FakeSocket, FakeVisibility } from '../api/fakes';
import { AbortedError, NetworkError } from '../api/errors';
import { SCOPE_STORAGE_KEY } from '../session/store';
import { setErrorSink } from '../report';
import { teamData } from '../test/fixtures/features/team/TeamPage';
import { fixtureLoaders, renderApp, snapshotWithRole, takeUnexpectedErrors } from '../test/helpers';
import type { SessionSnapshot } from '../session/types';

afterEach(() => {
  cleanup();
  expect(takeUnexpectedErrors()).toEqual([]);
});
beforeEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute('data-theme');
  teamData.value = 'secret of alice';
  teamData.fetches = 0;
});

const owner = snapshotWithRole('owner');
const SECRET_KEY = ['dozor', '00000000-0000-4000-8000-0000000000a1', 'all', 'team', 'secret'];

function recordDom(): { texts: string[]; stop: () => void } {
  const texts: string[] = [];
  const observer = new window.MutationObserver(() => { texts.push(document.body.textContent); });
  observer.observe(document.body, { subtree: true, childList: true, characterData: true });
  return { texts, stop: () => { observer.disconnect(); } };
}

// B1: a background probe that fails must not replace the panel by an error screen
describe('a failed background probe', () => {
  it('keeps the panel, the page and the draft; the failure is reported, not shown as a screen', async () => {
    const reported: unknown[] = [];
    const previous = setErrorSink((e) => reported.push(e));
    try {
      const { app, fake } = await renderApp({ width: 1440, path: '/settings/members', fake: { snapshot: owner } });
      fireEvent.change(await screen.findByLabelText('Draft'), { target: { value: 'unsaved text' } });
      fake.state.error = new NetworkError(new Error('offline'));
      await act(async () => { await app.services.session.load(); });
      // no error page of any kind (a lost link would be the 503 page, not the 500 one)
      expect(document.querySelector('.dze')).toBeNull();
      expect(screen.getByRole('navigation', { name: 'Настройки' })).toBeTruthy();
      expect(screen.getByDisplayValue('unsaved text')).toBeTruthy();
      expect(reported.some((e) => e instanceof NetworkError)).toBe(true);
    } finally {
      setErrorSink(previous);
    }
  });
});

// B2: a probe does not take this tab to the choice another tab stored
describe('a probe and the scope of the tab', () => {
  it('this tab stays on its environment when another tab stored another choice', async () => {
    const { app } = await renderApp({ width: 1440, path: '/incidents', fake: { snapshot: owner } });
    await screen.findByRole('heading', { level: 1 });
    act(() => { app.services.session.select('00000000-0000-4000-8000-0000000000a1', '00000000-0000-4000-8000-0000000000b2'); });
    // another tab chooses another company, in the storage they share
    localStorage.setItem(SCOPE_STORAGE_KEY, JSON.stringify({ companyId: '00000000-0000-4000-8000-0000000000a2', envId: null }));
    await act(async () => { await app.services.session.load(); });
    expect(screen.getByRole('button', { name: /Acme, staging/ })).toBeTruthy();
    expect(app.router.state.location.pathname).toBe('/incidents');
  });
});

// B3: account, role and scope are part of "what is on screen belongs to"
describe('another account, a changed role or a changed scope without a sign-out', () => {
  const viewerBob: SessionSnapshot = { ...snapshotWithRole('viewer'), user: { ...owner.user, id: 'u-2', email: 'bob@acme.test', name: 'Боб' } };

  it('another user of the same company: the old page, its data and its draft are gone, the cache is cleared, the guards run again', async () => {
    const { app, fake } = await renderApp({ width: 1440, path: '/settings/members', fake: { snapshot: owner } });
    await waitFor(() => { expect(screen.getByTestId('secret').textContent).toBe('secret of alice'); });
    fireEvent.change(screen.getByLabelText('Draft'), { target: { value: "alice's note" } });
    const fetches = teamData.fetches;
    const rec = recordDom();
    fake.state.snapshot = viewerBob;
    await act(async () => { await app.services.session.load(); });
    // another person starts at the start page (here the fixture has none: not found), not on the page of the previous one
    expect(await screen.findByRole('heading', { name: 'Такой страницы нет' })).toBeTruthy();
    expect(app.router.state.location.pathname).toBe('/');
    rec.stop();
    expect(screen.queryByTestId('secret')).toBeNull();
    expect(screen.queryByDisplayValue("alice's note")).toBeNull();
    expect(rec.texts.filter((t) => t.includes('secret of alice') && t.includes('Боб'))).toEqual([]);
    expect(app.queryClient.getQueryData(SECRET_KEY)).toBeUndefined();
    // Bob never triggered the admin page's fetch
    expect(teamData.fetches).toBe(fetches);
  });

  it('the same user downgraded from owner to viewer: the admin page goes', async () => {
    const { app, fake } = await renderApp({ width: 1440, path: '/settings/members', fake: { snapshot: owner } });
    await screen.findByTestId('secret');
    fake.state.snapshot = snapshotWithRole('viewer');
    await act(async () => { await app.services.session.load(); });
    expect(await screen.findByRole('heading', { name: 'Нет доступа' })).toBeTruthy();
    expect(screen.queryByTestId('secret')).toBeNull();
  });

  it('the same user whose scope became limited: a page for unrestricted scope goes', async () => {
    const { app, fake } = await renderApp({ width: 1440, path: '/settings/environments', fake: { snapshot: snapshotWithRole('admin', { unrestrictedScope: true }) } });
    await screen.findByTestId('secret');
    fake.state.snapshot = snapshotWithRole('admin', { unrestrictedScope: false });
    await act(async () => { await app.services.session.load(); });
    expect(await screen.findByRole('heading', { name: 'Нет доступа' })).toBeTruthy();
    expect(screen.queryByTestId('secret')).toBeNull();
  });

  it('an unchanged probe (same user, role, scope, company, environment) does not remount the page', async () => {
    const { app } = await renderApp({ width: 1440, path: '/settings/members', fake: { snapshot: owner } });
    fireEvent.change(await screen.findByLabelText('Draft'), { target: { value: 'keep' } });
    await act(async () => { await app.services.session.load(); });
    expect(screen.getByDisplayValue('keep')).toBeTruthy();
  });
});

// R2-5
describe('a navigation entry whose icon throws', () => {
  it('keeps the sidebar and shows the entry as text only', async () => {
    await renderApp({ width: 1440, path: '/incidents', fake: { snapshot: owner } });
    const nav = await screen.findByRole('navigation', { name: 'Основное меню' });
    expect(within(nav).getByRole('link', { name: 'Значок падает' })).toBeTruthy();
    expect(within(nav).getByRole('link', { name: /Инциденты/ })).toBeTruthy();
  });

  it('in the icon rail too, and a new page gives the entry another chance without taking the shell down', async () => {
    const { app } = await renderApp({ width: 834, path: '/incidents', fake: { snapshot: owner } });
    const rail = await screen.findByRole('navigation', { name: 'Меню (узкая панель)' });
    expect(within(rail).getByRole('link', { name: 'Значок падает' })).toBeTruthy();
    await act(async () => { await app.router.navigate({ to: '/reports' }); });
    expect(within(await screen.findByRole('navigation', { name: 'Меню (узкая панель)' })).getByRole('link', { name: 'Значок падает' })).toBeTruthy();
  });
});

// R2-2 at the level of the app: sign-out ends the session of the client
describe('a request still on its way when the user signs out', () => {
  it('is not delivered', async () => {
    let release: () => void = () => undefined;
    const fetchFn: typeof fetch = () => new Promise<Response>((resolve) => { release = () => { resolve(new Response('{"owner":"alice"}', { status: 200 })); }; });
    const { app } = await renderApp({ width: 1440, path: '/incidents', fake: { snapshot: owner }, boot: { fetch: fetchFn } });
    await screen.findByRole('heading', { level: 1 });
    const pending = app.services.api.request({ method: 'POST', path: '/x', idempotencyKey: 'late-answer-0001', parse: (r) => r }).catch((e: unknown) => e);
    act(() => { app.services.session.markSignedOut(); });
    await waitFor(() => { expect(app.router.state.location.pathname).toBe('/login'); });
    release();
    expect(await pending).toBeInstanceOf(AbortedError);
  });
});

// minor 1
describe('survivable failures around the session', () => {
  it('a BroadcastChannel that cannot be created does not cost the tab its cache clearing on sign-out', async () => {
    const reported: unknown[] = [];
    const previous = setErrorSink((e) => reported.push(e));
    try {
      const { app } = await renderApp({ width: 1440, path: '/incidents', fake: { snapshot: owner }, boot: { createChannel: () => { throw new Error('no channel here'); } } });
      await screen.findByRole('heading', { level: 1 });
      app.queryClient.setQueryData(['dozor', '00000000-0000-4000-8000-0000000000a1', 'all', 'x'], 1);
      act(() => { app.services.session.markSignedOut(); });
      await waitFor(() => { expect(app.queryClient.getQueryData(['dozor', '00000000-0000-4000-8000-0000000000a1', 'all', 'x'])).toBeUndefined(); });
      expect(reported.some((e) => e instanceof Error && e.message === 'no channel here')).toBe(true);
    } finally {
      setErrorSink(previous);
    }
  });
});

// minor 2
describe('a switch whose navigation fails', () => {
  it('shows a failure with a retry, never the old company page under the new header; the retry opens the new scope', async () => {
    const reported: unknown[] = [];
    const previous = setErrorSink((e) => reported.push(e));
    try {
      const { app } = await renderApp({ width: 1440, path: '/incidents/INC-A', fake: { snapshot: owner } });
      expect((await screen.findByTestId('entity')).textContent).toBe('INC-A');
      const spy = vi.spyOn(app.router, 'navigate').mockRejectedValueOnce(new Error('chunk failed'));
      act(() => { app.services.session.select('00000000-0000-4000-8000-0000000000a2', null); });
      expect(await screen.findByRole('heading', { name: 'Что-то сломалось у нас' })).toBeTruthy();
      expect(screen.queryByTestId('entity')).toBeNull();
      spy.mockRestore();
      fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
      await waitFor(() => { expect(app.router.state.location.pathname).toBe('/'); });
      expect(screen.queryByRole('heading', { name: 'Что-то сломалось у нас' })).toBeNull();
      expect(reported.some((e) => e instanceof Error && e.message === 'chunk failed')).toBe(true);
    } finally {
      setErrorSink(previous);
    }
  });
});

// minor 3
describe('the drawer and a switch', () => {
  it('a choice made inside the drawer closes it', async () => {
    await renderApp({ width: 390, path: '/incidents', fake: { snapshot: owner } });
    await screen.findByRole('heading', { level: 1 });
    fireEvent.click(screen.getByRole('button', { name: 'Открыть меню' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /Компания и окружение/ }));
    const staging = (await screen.findAllByRole('menuitem')).find((i) => i.textContent?.startsWith('staging') === true);
    if (staging === undefined) throw new Error('no staging item');
    fireEvent.click(staging);
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
  });
});

// minor 5
describe('features that did not load', () => {
  it('the notice offers a reload', async () => {
    const previous = setErrorSink(() => undefined);
    try {
      const loaders = { ...fixtureLoaders, '../features/broken/feature.ts': () => Promise.reject(new Error('chunk 404')) };
      await renderApp({ width: 1440, path: '/incidents', fake: { snapshot: owner }, boot: { loaders, strict: false } });
      expect(await screen.findByRole('button', { name: 'Перезагрузить' })).toBeTruthy();
    } finally {
      setErrorSink(previous);
    }
  });
});

// minor 7: the cap of the subscription is the contract's, and exceeding it is reported, not cut in silence
describe('more environments than one subscription may name', () => {
  it('subscribes to the first MAX_WS_ENVS and reports the rest', async () => {
    const reported: unknown[] = [];
    const previous = setErrorSink((e) => reported.push(e));
    try {
      const sockets: FakeSocket[] = [];
      const many = snapshotWithRole('owner', { environments: Array.from({ length: MAX_SUBSCRIBED_ENVS + 1 }, (_, i) => ({ id: `env-${i}`, key: i === 0 ? 'production' : `e${i}`, name: `e${i}` })) });
      await renderApp({
        width: 1440, path: '/incidents', fake: { snapshot: many },
        boot: { wsUrl: 'ws://x/ws', realtime: { createSocket: (u) => { const s = new FakeSocket(u); sockets.push(s); return s; }, locks: undefined, createChannel: undefined, visibility: new FakeVisibility() } },
      });
      await waitFor(() => { expect(sockets).toHaveLength(1); });
      sockets[0]?.open();
      const sent: unknown = JSON.parse(sockets[0]?.sent[0] ?? 'null');
      expect(sent).toMatchObject({ type: 'subscribe' });
      expect(typeof sent === 'object' && sent !== null && 'env_ids' in sent && Array.isArray(sent.env_ids) ? sent.env_ids.length : -1).toBe(MAX_SUBSCRIBED_ENVS);
      expect(reported.some((e) => e instanceof RangeError)).toBe(true);
    } finally {
      setErrorSink(previous);
    }
  });
});

// B4 at the level of the app: a refused socket is retried slowly, the tab does not sit on the lock
describe('a refused live connection', () => {
  it('re-probes the session, lets go of the lock and connects again after the slow retry', async () => {
    const sockets: FakeSocket[] = [];
    const { app, fake } = await renderApp({
      width: 1440,
      path: '/incidents',
      fake: { snapshot: owner },
      boot: {
        wsUrl: 'ws://x/ws',
        realtime: { createSocket: (u) => { const s = new FakeSocket(u); sockets.push(s); return s; }, locks: new FakeLocks(), createChannel: undefined, visibility: new FakeVisibility(), refusalRetryMs: 40 },
      },
    });
    await waitFor(() => { expect(sockets).toHaveLength(1); });
    sockets[0]?.open();
    const loads = fake.loads;
    act(() => { sockets[0]?.drop(4403); });
    await waitFor(() => { expect(fake.loads).toBe(loads + 1); });
    await waitFor(() => { expect(sockets.length).toBeGreaterThanOrEqual(2); }, { timeout: 3000 });
    expect(app.services.session.getState().status).toBe('authenticated');
  });
});
