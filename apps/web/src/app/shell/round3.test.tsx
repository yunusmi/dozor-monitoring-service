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
const CACHE_KEY = ['dozor', 'c-acme', 'all', 'incidents', 'list'];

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
    act(() => { app.services.session.select('c-padel', null); });
    await waitFor(() => { expect(app.router.state.location.pathname).toBe('/'); });
    expect(app.queryClient.getQueryData(CACHE_KEY)).toEqual({ fetchedAs: 'owner' });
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
    act(() => { app.services.session.select('c-padel', null); });
    expect(pendingShown()).toBe(true);
    expect(screen.queryByText('Загрузка идёт дольше обычного.')).toBeNull();
    act(() => { vi.advanceTimersByTime(9_000); });
    expect(screen.queryByText('Загрузка идёт дольше обычного.')).toBeNull();
    act(() => { vi.advanceTimersByTime(1_500); });
    expect(screen.getByText('Загрузка идёт дольше обычного.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Повторить' })).toBeTruthy();
    expect(screen.queryByText('Что-то пошло не так')).toBeNull();
    expect(screen.queryByTestId('entity')).toBeNull();
    // 60 more seconds: still no error screen, the navigation is still running
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(screen.queryByText('Что-то пошло не так')).toBeNull();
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
      act(() => { app.services.session.select('c-padel', null); });
      act(() => { vi.advanceTimersByTime(10_500); });
      // retry while the first attempt still runs: the first is superseded
      vi.useRealTimers();
      fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
      expect(await screen.findByText('Что-то пошло не так')).toBeTruthy();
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
    expect(await screen.findByText('Нужно войти')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Войти' }));
    await waitFor(() => { expect(app.router.state.location.pathname).toBe('/login'); });
  });
});
