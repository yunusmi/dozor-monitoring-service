import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setErrorSink } from '../report';
import { renderApp, snapshotWithRole, takeUnexpectedErrors } from '../test/helpers';

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  expect(takeUnexpectedErrors()).toEqual([]);
});
beforeEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute('data-theme');
});

const owner = snapshotWithRole('owner');
/** The loading state of the page (the on-call block says "loading" too, so the text alone is ambiguous). */
const pendingShown = (): boolean => document.querySelector('.app-pending') !== null;
const CACHE_KEY = ['dozor', '00000000-0000-4000-8000-0000000000a1', 'all', 'incidents', 'list'];

// R3-1: a role or scope change while the page stays allowed
describe('a change of rights in the same company', () => {
  it('clears the cache of the company even when the page stays allowed (owner -> viewer on a viewer page)', async () => {
    const { app, fake } = await renderApp({ width: 1440, path: '/incidents', fake: { snapshot: owner } });
    await screen.findByRole('heading', { level: 1 });
    app.queryClient.setQueryData(CACHE_KEY, { fetchedAs: 'owner' });
    fake.state.snapshot = snapshotWithRole('viewer');
    await act(async () => { await app.services.session.load(); });
    // the page /incidents is still open to a viewer, but what was fetched as owner is gone
    await waitFor(() => { expect(app.queryClient.getQueryData(CACHE_KEY)).toBeUndefined(); });
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Инциденты');
    expect(screen.queryByText('Нет доступа')).toBeNull();
  });

  it('also when only the environment scope became limited', async () => {
    const { app, fake } = await renderApp({ width: 1440, path: '/incidents', fake: { snapshot: snapshotWithRole('admin', { unrestrictedScope: true }) } });
    await screen.findByRole('heading', { level: 1 });
    app.queryClient.setQueryData(CACHE_KEY, { fetchedAs: 'unrestricted' });
    fake.state.snapshot = snapshotWithRole('admin', { unrestrictedScope: false });
    await act(async () => { await app.services.session.load(); });
    await waitFor(() => { expect(app.queryClient.getQueryData(CACHE_KEY)).toBeUndefined(); });
  });

  it('an unchanged probe, and a switch to ANOTHER company, do not clear the cache of the first (keys carry the company)', async () => {
    const { app } = await renderApp({ width: 1440, path: '/incidents', fake: { snapshot: owner } });
    await screen.findByRole('heading', { level: 1 });
    app.queryClient.setQueryData(CACHE_KEY, { fetchedAs: 'owner' });
    await act(async () => { await app.services.session.load(); });
    expect(app.queryClient.getQueryData(CACHE_KEY)).toEqual({ fetchedAs: 'owner' });
    act(() => { app.services.session.select('00000000-0000-4000-8000-0000000000a2', null); });
    await waitFor(() => { expect(app.router.state.location.pathname).toBe('/'); });
    expect(app.queryClient.getQueryData(CACHE_KEY)).toEqual({ fetchedAs: 'owner' });
  });

  // F2: the rights are remembered per company, so a change that arrives while the user is in ANOTHER company is not lost
  it('clears the cache of company A when its rights dropped while the user was in company B, and keeps the cache of B', async () => {
    const { app, fake } = await renderApp({ width: 1440, path: '/incidents', fake: { snapshot: snapshotWithRole('admin') } });
    await screen.findByRole('heading', { level: 1 });
    const B_KEY = ['dozor', '00000000-0000-4000-8000-0000000000a2', 'all', 'incidents', 'list'];
    app.queryClient.setQueryData(CACHE_KEY, { fetchedAs: 'admin' });
    act(() => { app.services.session.select('00000000-0000-4000-8000-0000000000a2', null); });
    await waitFor(() => { expect(app.router.state.location.pathname).toBe('/'); });
    app.queryClient.setQueryData(B_KEY, { fetchedAs: 'viewer' });
    expect(app.queryClient.getQueryData(CACHE_KEY)).toEqual({ fetchedAs: 'admin' });
    // while in B the role in A drops to viewer
    fake.state.snapshot = snapshotWithRole('viewer');
    await act(async () => { await app.services.session.load(); });
    await waitFor(() => { expect(app.queryClient.getQueryData(CACHE_KEY)).toBeUndefined(); });
    expect(app.queryClient.getQueryData(B_KEY)).toEqual({ fetchedAs: 'viewer' });
    // back in A nothing of the admin rights is served
    act(() => { app.services.session.select('00000000-0000-4000-8000-0000000000a1', null); });
    expect(app.queryClient.getQueryData(CACHE_KEY)).toBeUndefined();
  });
});

// T-088 review: cache clearing fails closed, and a company that is gone takes its cache with it
describe('what the cache clearing cannot attribute, and companies that disappear', () => {
  it('a key that queryKey() did not build is dropped on a change of rights (it cannot be told from whose it is)', async () => {
    const { app, fake } = await renderApp({ width: 1440, path: '/incidents', fake: { snapshot: owner } });
    await screen.findByRole('heading', { level: 1 });
    app.queryClient.setQueryData(['incidents', 'list'], { fetchedAs: 'owner' });
    app.queryClient.setQueryData(['dozor', '00000000-0000-4000-8000-0000000000a2', 'all', 'incidents', 'list'], { other: 'company' });
    fake.state.snapshot = snapshotWithRole('viewer');
    await act(async () => { await app.services.session.load(); });
    await waitFor(() => { expect(app.queryClient.getQueryData(['incidents', 'list'])).toBeUndefined(); });
    // a properly built key of ANOTHER company stays
    expect(app.queryClient.getQueryData(['dozor', '00000000-0000-4000-8000-0000000000a2', 'all', 'incidents', 'list'])).toEqual({ other: 'company' });
  });

  it('a company that left the snapshot loses its cache and its remembered rights', async () => {
    const { app, fake } = await renderApp({ width: 1440, path: '/incidents', fake: { snapshot: owner } });
    await screen.findByRole('heading', { level: 1 });
    const GONE = ['dozor', '00000000-0000-4000-8000-0000000000a2', 'all', 'incidents', 'list'];
    app.queryClient.setQueryData(GONE, { fetchedAs: 'member' });
    app.queryClient.setQueryData(CACHE_KEY, { fetchedAs: 'owner' });
    fake.state.snapshot = { ...owner, companies: owner.companies.filter((c) => c.id !== '00000000-0000-4000-8000-0000000000a2') };
    await act(async () => { await app.services.session.load(); });
    await waitFor(() => { expect(app.queryClient.getQueryData(GONE)).toBeUndefined(); });
    // the company the user is in is not touched by the removal of another one
    expect(app.queryClient.getQueryData(CACHE_KEY)).toEqual({ fetchedAs: 'owner' });
  });

  it('a company removed and then added back with other rights starts with a clean cache and its new rights are the ones remembered', async () => {
    const { app, fake } = await renderApp({ width: 1440, path: '/incidents', fake: { snapshot: owner } });
    await screen.findByRole('heading', { level: 1 });
    const BACK = ['dozor', '00000000-0000-4000-8000-0000000000a2', 'all', 'incidents', 'list'];
    const companyApp = owner.companies.find((c) => c.id === '00000000-0000-4000-8000-0000000000a2');
    if (companyApp === undefined) throw new Error('fixture');
    app.queryClient.setQueryData(BACK, { fetchedAs: 'old rights' });
    fake.state.snapshot = { ...owner, companies: owner.companies.filter((c) => c.id !== '00000000-0000-4000-8000-0000000000a2') };
    await act(async () => { await app.services.session.load(); });
    await waitFor(() => { expect(app.queryClient.getQueryData(BACK)).toBeUndefined(); });
    fake.state.snapshot = { ...owner, companies: owner.companies.map((c) => (c.id === '00000000-0000-4000-8000-0000000000a2' ? { ...c, role: 'viewer' } : c)) };
    await act(async () => { await app.services.session.load(); });
    expect(app.queryClient.getQueryData(BACK)).toBeUndefined();
    // data fetched under the new rights survives an unchanged probe (the remembered rights are the new ones)
    app.queryClient.setQueryData(BACK, { fetchedAs: 'viewer' });
    await act(async () => { await app.services.session.load(); });
    expect(app.queryClient.getQueryData(BACK)).toEqual({ fetchedAs: 'viewer' });
  });
});

// m2: a slow page is not a failed page
describe('a switch whose navigation is slow or fails', () => {
  it('shows the loading state and, after a while, a "slow" notice with a retry: never an error while the navigation still runs; it opens when it arrives', async () => {
    const { app } = await renderApp({ width: 1440, path: '/incidents/INC-A', fake: { snapshot: owner } });
    expect((await screen.findByTestId('entity')).textContent).toBe('INC-A');
    let arrive: () => void = () => undefined;
    const spy = vi.spyOn(app.router, 'navigate').mockImplementationOnce(() => new Promise<void>((resolve) => { arrive = resolve; }));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    act(() => { app.services.session.select('00000000-0000-4000-8000-0000000000a2', null); });
    expect(pendingShown()).toBe(true);
    expect(screen.queryByText('Загрузка идёт дольше обычного.')).toBeNull();
    act(() => { vi.advanceTimersByTime(9_000); });
    expect(screen.queryByText('Загрузка идёт дольше обычного.')).toBeNull();
    act(() => { vi.advanceTimersByTime(1_500); });
    expect(screen.getByText('Загрузка идёт дольше обычного.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Повторить' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Что-то сломалось у нас' })).toBeNull();
    expect(screen.queryByTestId('entity')).toBeNull();
    // 60 more seconds: still no error screen, the navigation is still running
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(screen.queryByRole('heading', { name: 'Что-то сломалось у нас' })).toBeNull();
    // it arrives: the new scope opens
    vi.useRealTimers();
    await act(async () => { arrive(); await Promise.resolve(); });
    await waitFor(() => { expect(pendingShown()).toBe(false); });
    expect(screen.queryByText('Загрузка идёт дольше обычного.')).toBeNull();
    spy.mockRestore();
  });

  it('a failed navigation shows the error screen and is reported exactly once; a superseded attempt that fails later is not reported', async () => {
    const reported: unknown[] = [];
    const previous = setErrorSink((e) => reported.push(e));
    try {
      const { app } = await renderApp({ width: 1440, path: '/incidents/INC-A', fake: { snapshot: owner } });
      await screen.findByTestId('entity');
      let failLate: (e: Error) => void = () => undefined;
      const spy = vi.spyOn(app.router, 'navigate')
        .mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { failLate = reject; }))
        .mockRejectedValueOnce(new Error('second attempt failed'));
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      act(() => { app.services.session.select('00000000-0000-4000-8000-0000000000a2', null); });
      act(() => { vi.advanceTimersByTime(10_500); });
      // retry while the first attempt still runs: the first is superseded
      vi.useRealTimers();
      fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
      expect(await screen.findByRole('heading', { name: 'Что-то сломалось у нас' })).toBeTruthy();
      expect(reported.filter((e) => e instanceof Error && e.message === 'second attempt failed')).toHaveLength(1);
      // the superseded attempt fails afterwards: nobody is told
      await act(async () => { failLate(new Error('first attempt failed')); await Promise.resolve(); });
      expect(reported.some((e) => e instanceof Error && e.message === 'first attempt failed')).toBe(false);
      expect(reported.filter((e) => e instanceof Error && /attempt/.test(e.message))).toHaveLength(1);
      spy.mockRestore();
    } finally {
      setErrorSink(previous);
    }
  });
});

// minor 10
describe('the signed-out screen', () => {
  it('offers sign-in when the app has a sign-in route that the guard was told not to use', async () => {
    const { app } = await renderApp({ width: 1440, path: '/incidents', fake: { signedOut: true }, boot: { loginPath: null } });
    expect(await screen.findByRole('heading', { level: 1, name: 'Войдите ещё раз' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Войти' }));
    await waitFor(() => { expect(app.router.state.location.pathname).toBe('/login'); });
    // F3: the page the user was on comes back after sign-in
    expect(app.router.state.location.search).toMatchObject({ next: '/incidents' });
  });

  it('does not carry an unsafe or looping return address to the sign-in route', async () => {
    const { app } = await renderApp({ width: 1440, path: '/incidents?x=1', fake: { signedOut: true }, boot: { loginPath: null } });
    fireEvent.click(await screen.findByRole('button', { name: 'Войти' }));
    await waitFor(() => { expect(app.router.state.location.pathname).toBe('/login'); });
    expect(app.router.state.location.search).toMatchObject({ next: '/incidents?x=1' });
  });

  // the return address is read from the address bar, i.e. from an attacker's link: it must never become `next`
  // CHANGED (T-539, was: the signed-out screen with "Войти"): the router reads such an address as an unknown path of this origin, and a
  // guest at an unknown address gets the 404 page, not the sign-in (ERRORS.md): nothing is offered, so nothing can carry it
  it.each([
    ['protocol-relative', '//evil.test/x'],
    ['slash, backslash', '/\\evil.test'],
  ])('a foreign-looking address (%s) is a 404 for a guest, with no way to sign in through it', async (_name, path) => {
    await renderApp({ width: 1440, path, fake: { signedOut: true }, boot: { loginPath: null } });
    expect(await screen.findByRole('heading', { level: 1, name: 'Такой страницы нет' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Войти' })).toBeNull();
    expect(screen.queryByRole('navigation')).toBeNull();
    expect(window.location.hostname).not.toBe('evil.test');
  });

  it.each([
    ['the sign-in page itself (a loop)', '/login', undefined],
  ])('carries no foreign return address for %s', async (_name, path, expected) => {
    const { app } = await renderApp({ width: 1440, path, fake: { signedOut: true }, boot: { loginPath: null } });
    fireEvent.click(await screen.findByRole('button', { name: 'Войти' }));
    await waitFor(() => { expect(app.router.state.location.pathname).toBe('/login'); });
    // the router reads such an address as a path of THIS origin; that, or nothing, is all that may be carried
    expect((app.router.state.location.search as { next?: unknown }).next).toBe(expected);
    expect(window.location.hostname).not.toBe('evil.test');
  });
});

describe('the stylesheet', () => {
  it('styles .app-slow (the notice of a slow switch)', () => {
    expect(readFileSync(join(process.cwd(), 'src/app/app.css'), 'utf8')).toMatch(/\.app-slow\s*\{[^}]*display:\s*flex/);
  });
});
