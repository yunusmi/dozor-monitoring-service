import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, NetworkError } from '../../app/api/errors';
import { App } from '../../app/App';
import { defineFeature } from '../../app/features/contract';
import { defineMessages, validateBundle } from '../../app/i18n/messages';
import { fixtureLoaders, renderApp, snapshotWithRole, takeUnexpectedErrors } from '../../app/test/helpers';
import { renderProbe, probeLoaders, type RoleOptions } from '../search/probe.test-utils';
import { NoticeBanner, OfflineBanner } from './Banners';
import { ErrorScreen, kindOfError } from './ErrorScreen';
import { EMPTY_KINDS, ListEmpty, type EmptyKind } from './ListEmpty';
import { messages } from './messages';
import { guardImport, hasUnsavedForm, RELOAD_KEY, RELOAD_WINDOW_MS, reloadOnce, resetReloadState, UpdateRequiredError } from './update';
import { useAutoRetry } from './useCountdown';
import { failedChecksOf } from './failedChecks';

let online = true;
function setOnline(value: boolean): void {
  online = value;
  act(() => { window.dispatchEvent(new Event(value ? 'online' : 'offline')); });
}

beforeEach(() => {
  online = true;
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => online });
  localStorage.clear();
  document.documentElement.removeAttribute('data-theme');
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  expect(takeUnexpectedErrors()).toEqual([]);
});

const role = (r: string, unrestrictedScope = true): RoleOptions => ({ role: r, unrestrictedScope });
const path = (app: Awaited<ReturnType<typeof renderProbe>>): string => app.app.router.state.location.pathname;

describe('X7 empty states: the right next step per role', () => {
  const TITLES: Record<EmptyKind, string> = {
    services: 'Сервисов пока нет',
    incidents: 'Открытых инцидентов нет',
    schedules: 'Дежурства не настроены',
    agents: 'Агентов нет',
    channels: 'Некуда отправлять алерты',
  };

  it('every list has its heading and text from the mockup', async () => {
    await renderProbe(<>{(Object.keys(TITLES) as EmptyKind[]).map((k) => <ListEmpty key={k} kind={k} headingLevel={3} />)}</>, role('owner'));
    for (const title of Object.values(TITLES)) expect(await screen.findByRole('heading', { name: title })).toBeTruthy();
    expect(screen.getByText(/Добавьте первый сервис и его healthcheck-эндпоинт/)).toBeTruthy();
    expect(screen.getByText(/Всё работает\./)).toBeTruthy();
  });

  it('services: an engineer gets "Добавить сервис" that opens the form; a viewer gets no button and is told whom to ask', async () => {
    const eng = await renderProbe(<ListEmpty kind="services" />, role('engineer'));
    fireEvent.click(await screen.findByRole('button', { name: 'Добавить сервис' }));
    await waitFor(() => { expect(path(eng)).toBe('/services/new'); });
    cleanup();

    await renderProbe(<ListEmpty kind="services" />, role('viewer'));
    await screen.findByRole('heading', { name: 'Сервисов пока нет' });
    expect(screen.queryByRole('button', { name: 'Добавить сервис' })).toBeNull();
    expect(screen.getByText(/добавляет инженер или администратор/)).toBeTruthy();
  });

  it('schedules: an engineer or above with an unrestricted scope (BUSINESS_LOGIC 1, Q-51); agents: an administrator', async () => {
    const node = <><ListEmpty kind="schedules" headingLevel={3} /><ListEmpty kind="agents" headingLevel={3} /></>;
    await renderProbe(node, role('viewer'));
    await screen.findByRole('heading', { name: 'Агентов нет' });
    expect(screen.queryByRole('button', { name: 'Создать расписание' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Подключить агента' })).toBeNull();
    cleanup();

    await renderProbe(node, role('engineer', false));
    await screen.findByRole('heading', { name: 'Агентов нет' });
    expect(screen.queryByRole('button', { name: 'Создать расписание' })).toBeNull();
    expect(screen.getByText(/Расписание создаёт инженер или администратор с доступом ко всем окружениям/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Подключить агента' })).toBeNull();
    cleanup();

    // CHANGED (T-375 D5): agents are company-level like their route, so a limited administrator is told whom to ask
    await renderProbe(node, role('admin', false));
    await screen.findByRole('heading', { name: 'Агентов нет' });
    expect(screen.queryByRole('button', { name: 'Создать расписание' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Подключить агента' })).toBeNull();
    expect(screen.getByText('Агента подключает администратор компании.')).toBeTruthy();
    cleanup();

    // CHANGED (T-375 D5, was: a button to `/schedules/new`, a route nobody registers): no screen creates a schedule yet, so no button;
    // a caller with its own way to create one passes `onAction`
    await renderProbe(node, role('engineer', true));
    await screen.findByRole('heading', { name: 'Дежурства не настроены' });
    expect(screen.queryByRole('button', { name: 'Создать расписание' })).toBeNull();
    expect(screen.getByText(/Создайте ротацию, чтобы алерт получал тот, кто дежурит/)).toBeTruthy();
    cleanup();

    const create = vi.fn();
    await renderProbe(<ListEmpty kind="schedules" onAction={create} />, role('engineer', true));
    fireEvent.click(await screen.findByRole('button', { name: 'Создать расписание' }));
    expect(create).toHaveBeenCalledTimes(1);
    cleanup();

    // CHANGED (T-375 D5, was: `/agents/new`, not a route): the agents page, whose own «Подключить агента» opens the dialog
    const app = await renderProbe(node, role('admin', true));
    fireEvent.click(await screen.findByRole('button', { name: 'Подключить агента' }));
    await waitFor(() => { expect(path(app)).toBe('/agents'); });
  });

  it('incidents and notification channels: every role gets the step', async () => {
    const history = vi.fn();
    const app = await renderProbe(<><ListEmpty kind="incidents" headingLevel={3} onAction={history} /><ListEmpty kind="channels" headingLevel={3} /></>, role('viewer', false));
    fireEvent.click(await screen.findByRole('button', { name: 'История инцидентов' }));
    expect(history).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Настроить уведомления' }));
    await waitFor(() => { expect(path(app)).toBe('/profile'); });
  });

  it('incidents without a caller: no button (CHANGED T-375 D5: was `/incidents/history`, not a route; the history is a view of the incidents page)', async () => {
    await renderProbe(<ListEmpty kind="incidents" />, role('viewer'));
    await screen.findByRole('heading', { name: 'Открытых инцидентов нет' });
    expect(within(screen.getByRole('main')).queryByRole('button')).toBeNull();
  });

  it('incidents with a caller: the button takes the caller\'s step, and a note is shown (T-444: the unused `search` kind is gone)', async () => {
    const history = vi.fn();
    await renderProbe(<ListEmpty kind="incidents" onAction={history} note="Последний закрыт 2 дня назад" />, role('viewer'));
    fireEvent.click(await screen.findByRole('button', { name: 'История инцидентов' }));
    expect(history).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Последний закрыт 2 дня назад')).toBeTruthy();
    expect(Object.keys(EMPTY_KINDS)).not.toContain('search');
    expect(Object.keys(messages.ru).filter((k) => k.startsWith('emptySearch'))).toEqual([]);
  });

  it('English texts exist for every kind and the same step is offered', async () => {
    await renderProbe(<><ListEmpty kind="services" headingLevel={3} /><ListEmpty kind="agents" headingLevel={3} /></>, { role: 'owner', locale: 'en' });
    expect(await screen.findByRole('heading', { name: 'No services yet' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Add a service' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Connect an agent' })).toBeTruthy();
    expect(Object.keys(EMPTY_KINDS)).toHaveLength(5);
    expect(Object.keys(messages.ru)).toEqual(Object.keys(messages.en));
  });
});

describe('X8 error pages (ERRORS.md)', () => {
  it('the words of the pages (a bundle of the lazy chunk) are a valid bundle in both languages', async () => {
    const { pageMessages } = await import('./ErrorScreenView');
    expect(validateBundle(pageMessages)).toEqual([]);
    expect(validateBundle(messages)).toEqual([]);
  });

  it('the route titles of the bare pages are the same words as the tab titles of the shared table (a copy kept out of the first load)', async () => {
    const { ERROR_PAGE_TAB_TEXTS } = await import('@dozor/ui/error-page');
    for (const locale of ['ru', 'en'] as const) {
      for (const key of ['tabOffline', 'tabMaintenance', 'tabUnavailable'] as const) {
        expect(messages[locale][key], `${locale}.${key}`).toBe(ERROR_PAGE_TAB_TEXTS[locale][key]);
      }
    }
  });

  it('404 of an incident: its own words, "К инцидентам" leads to the list, the picture is hidden and the heading has the focus', async () => {
    const app = await renderProbe(<ErrorScreen kind="notFound" entity="incident" backTo="/incidents" />, role('viewer'));
    const heading = await screen.findByRole('heading', { level: 2, name: 'Такого инцидента нет' });
    expect(screen.getByText('Возможно, он в другом окружении или компании, или у вас нет к нему доступа')).toBeTruthy();
    expect(screen.getByText('Ошибка 404')).toBeTruthy();
    expect(document.querySelector('.dze-art')?.getAttribute('aria-hidden')).toBe('true');
    await waitFor(() => { expect(document.activeElement).toBe(heading); });
    await waitFor(() => { expect(document.title).toBe('Инцидент не найден · Dozor'); });
    expect(screen.getByRole('button', { name: 'Назад' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'К инцидентам' }));
    await waitFor(() => { expect(path(app)).toBe('/incidents'); });
  });

  it('403: says why, leads home or back, no retry (repeating does not help)', async () => {
    const app = await renderProbe(<ErrorScreen kind="forbidden" />, role('viewer'));
    expect(await screen.findByRole('heading', { name: 'Нет доступа' })).toBeTruthy();
    expect(screen.getByText('Эту страницу открывают с другой ролью. Попросите доступ у администратора компании')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Повторить' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'На главную' }));
    await waitFor(() => { expect(path(app)).toBe('/'); });
  });

  it('500: the retry runs the caller\'s retry; the phrase about checks and alerts is here, with a way to write to us; red bars', async () => {
    const retry = vi.fn();
    await renderProbe(<ErrorScreen kind="server" onRetry={retry} />, role('viewer'));
    expect(await screen.findByRole('heading', { name: 'Что-то сломалось у нас' })).toBeTruthy();
    expect(screen.getByText('Вы ни при чём. Проверки и алерты работают отдельно от этой страницы. Попробуйте ещё раз')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Написать нам' }).getAttribute('href')).toBe('mailto:contact@dozor.run');
    expect(document.querySelector('.dze')?.getAttribute('data-tone')).toBe('bad');
    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('a failure is read by its kind: 429 waits, 502-504 check by themselves, no network is the offline page; no details are shown', async () => {
    const limited = new ApiError({ code: 'rate_limited', status: 429, message: 'secret detail', headers: new Headers({ 'retry-after': '20' }) });
    await renderProbe(<ErrorScreen kind="server" error={limited} onRetry={() => undefined} />, role('viewer'));
    expect(await screen.findByRole('heading', { name: 'Слишком много запросов' })).toBeTruthy();
    expect(screen.getByText('Мы ненадолго притормозили. Продолжить можно через 0:20')).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Повторить' }).disabled).toBe(true);
    expect(document.body.textContent).not.toContain('secret detail');
    cleanup();
    await renderProbe(<ErrorScreen kind="server" error={new ApiError({ code: 'unknown_code', status: 503, message: 'upstream 10.0.0.7' })} />, role('viewer'));
    expect(await screen.findByRole('heading', { name: 'Dozor сейчас не отвечает' })).toBeTruthy();
    expect(screen.getByText('Скорее всего, это ненадолго. Страница проверит сама через 0:10')).toBeTruthy();
    // the phrase about checks and alerts stands only on 500: if the whole server is down it would not be true
    expect(document.body.textContent).not.toContain('Проверки и алерты работают отдельно');
    expect(document.body.textContent).not.toContain('10.0.0.7');
    expect(kindOfError(new NetworkError(new Error('x')), false)).toBe('offline');
    expect(kindOfError(new TypeError('Failed to fetch dynamically imported module: /assets/a.js'), true)).toBe('update');
    expect(kindOfError(new Error('boom'), true)).toBe('server');
  });

  it('429: the button turns on once the Retry-After countdown is over; the countdown is announced once', async () => {
    const retry = vi.fn();
    await renderProbe(<ErrorScreen kind="rateLimited" retryAfter={2} onRetry={retry} />, role('viewer'));
    const button = await screen.findByRole('button', { name: 'Повторить' });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    await waitFor(() => { expect(screen.getAllByRole('status').some((s) => s.textContent === 'Мы ненадолго притормозили. Продолжить можно через 0:02')).toBe(true); });
    await waitFor(() => { expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Повторить' }).disabled).toBe(false); }, { timeout: 4000 });
    // the live region still says what it said once, not the current count
    expect(screen.getAllByRole('status').some((s) => s.textContent === 'Мы ненадолго притормозили. Продолжить можно через 0:02')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('offline: retry without a network only says so; the page opens by itself on the online event', async () => {
    const retry = vi.fn();
    online = false;
    await renderProbe(<ErrorScreen kind="offline" onRetry={retry} />, role('viewer'));
    await screen.findByRole('heading', { name: 'Нет интернета' });
    const page = (): HTMLElement => document.querySelector<HTMLElement>('.dze') ?? document.body;
    fireEvent.click(within(page()).getByRole('button', { name: 'Повторить' }));
    expect(retry).not.toHaveBeenCalled();
    expect(screen.getByText('Связи всё ещё нет')).toBeTruthy();
    setOnline(true);
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('maintenance shows the planned end and checks by itself; without an end the sentence has no time; yellow bars', async () => {
    const retry = vi.fn();
    const until = new Date(2027, 0, 1, 15, 30);
    await renderProbe(<ErrorScreen kind="maintenance" until={until} onRetry={retry} />, role('viewer'));
    expect(await screen.findByText('Панель ненадолго недоступна. Закончим примерно в 15:30, страница откроется сама')).toBeTruthy();
    expect(document.querySelector('.dze')?.getAttribute('data-tone')).toBe('warn');
    fireEvent.click(screen.getByRole('button', { name: 'Проверить сейчас' }));
    expect(retry).toHaveBeenCalledTimes(1);
    cleanup();
    await renderProbe(<ErrorScreen kind="maintenance" />, role('viewer'));
    expect(await screen.findByText('Панель ненадолго недоступна. Страница откроется сама')).toBeTruthy();
  });

  it('401 and 410: sign in again back to this address; an old reset link asks for a new one', async () => {
    const login = Object.fromEntries(Object.entries(fixtureLoaders).filter(([p]) => p.includes('/login/')));
    const app = await renderProbe(<ErrorScreen kind="signedOut" />, role('viewer'), { boot: { loaders: { ...probeLoaders, ...login } } });
    expect(await screen.findByRole('heading', { name: 'Войдите ещё раз' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Войти' }));
    await waitFor(() => { expect(path(app)).toBe('/login'); });
    expect(new URLSearchParams(app.app.router.state.location.searchStr).get('next')).toBe('/probe');
    cleanup();
    await renderProbe(<ErrorScreen kind="gone" requestNewTo="/forgot-password" />, role('viewer'));
    expect(await screen.findByRole('heading', { name: 'Ссылка больше не работает' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Запросить новую' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Войти' })).toBeNull();
  });

  it('update: "Обновить страницу" reloads', async () => {
    const reload = vi.fn();
    const original = window.location;
    Object.defineProperty(window, 'location', { configurable: true, value: { ...original, reload } });
    try {
      await renderProbe(<ErrorScreen kind="update" />, role('viewer'));
      expect(await screen.findByRole('heading', { name: 'Вышла новая версия' })).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Обновить страницу' }));
      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: original });
    }
  });

  it('English wording and the tab title of the reason', async () => {
    await renderProbe(<ErrorScreen kind="server" onRetry={() => undefined} />, { role: 'viewer', locale: 'en' });
    expect(await screen.findByRole('heading', { name: 'Something broke on our side' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(screen.getByText('Error 500')).toBeTruthy();
    await waitFor(() => { expect(document.title).toBe('Server error · Dozor'); });
  });

  it('the three pages are reachable by address on the whole window, with an h1, a title and the language switch', async () => {
    for (const [p, heading, title] of [['/offline', 'Нет интернета', 'Нет интернета'], ['/down-for-maintenance', 'Плановые работы', 'Плановые работы'], ['/server-error', 'Dozor сейчас не отвечает', 'Dozor не отвечает']] as const) {
      const { unmount } = await renderApp({ path: p, fake: { snapshot: snapshotWithRole('viewer') }, boot: { loaders: probeLoaders } });
      // the page is a lazy chunk loaded on the first visit: on a loaded machine that alone took more than the default 1 s (T-138)
      expect(await screen.findByRole('heading', { level: 1, name: heading })).toBeTruthy();
      expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
      expect(document.querySelector('.dze')?.hasAttribute('data-in')).toBe(false);
      expect(screen.getByRole('button', { name: 'English' })).toBeTruthy();
      await waitFor(() => { expect(document.title).toBe(`${title} · Dozor`); });
      unmount();
    }
  });

  it('maintenance by address reads its planned end from ?until=', async () => {
    const until = new Date(2027, 0, 1, 15, 30).toISOString();
    await renderApp({ path: `/down-for-maintenance?until=${encodeURIComponent(until)}`, fake: { signedOut: true }, boot: { loaders: probeLoaders } });
    expect(await screen.findByText('Панель ненадолго недоступна. Закончим примерно в 15:30, страница откроется сама')).toBeTruthy();
  });

  it('an unknown address shows 404 to a guest too, on the whole window, not the sign-in form', async () => {
    const { app } = await renderApp({ path: '/no/such/page', fake: { signedOut: true } });
    expect(await screen.findByRole('heading', { level: 1, name: 'Такой страницы нет' })).toBeTruthy();
    expect(app.router.state.location.pathname).toBe('/no/such/page');
    expect(screen.queryByRole('navigation', { name: 'Основное меню' })).toBeNull();
    await waitFor(() => { expect(document.title).toBe('Страница не найдена · Dozor'); });
  });

  it('the router itself going down is the branded 500 on the whole window: reported, no menu, "Повторить" reloads', async () => {
    const { app } = await renderApp({ path: '/incidents', fake: { snapshot: snapshotWithRole('owner') } });
    cleanup();
    const reload = vi.fn();
    vi.spyOn(window, 'location', 'get').mockReturnValue({ ...window.location, reload });
    const silence = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // a router that cannot render: RouterProvider throws, the boundary of App catches it
    const broken = {} as typeof app.router;
    render(<App services={app.services} queryClient={app.queryClient} router={broken} realtime={null} timeZonePolicy="profile-first" strictI18n />);
    const heading = await screen.findByRole('heading', { level: 1, name: 'Что-то сломалось у нас' });
    expect(screen.getByText('Вы ни при чём. Проверки и алерты работают отдельно от этой страницы. Попробуйте ещё раз')).toBeTruthy();
    expect(screen.getByText('Ошибка 500')).toBeTruthy();
    expect(screen.queryByRole('navigation')).toBeNull();
    await waitFor(() => { expect(document.activeElement).toBe(heading); });
    await waitFor(() => { expect(document.title).toBe('Ошибка сервера · Dozor'); });
    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
    expect(reload).toHaveBeenCalledTimes(1);
    silence.mockRestore();
    // the failure was reported, as every crash is
    expect(takeUnexpectedErrors().length).toBeGreaterThan(0);
  });
});

describe('X8 automatic checks', () => {
  function Auto({ check }: { check: () => void }) {
    const { left, checkNow } = useAutoRetry(check);
    return <button type="button" onClick={checkNow}>{left}</button>;
  }

  it('503 checks every 10 s, and every 30 s after five failures; "check now" starts the wait again', () => {
    vi.useFakeTimers();
    try {
      const check = vi.fn();
      render(<Auto check={check} />);
      for (let i = 1; i <= 5; i += 1) {
        act(() => { vi.advanceTimersByTime(10_000); });
        expect(check).toHaveBeenCalledTimes(i);
      }
      act(() => { vi.advanceTimersByTime(20_000); });
      expect(check).toHaveBeenCalledTimes(5);
      act(() => { vi.advanceTimersByTime(10_000); });
      expect(check).toHaveBeenCalledTimes(6);
      fireEvent.click(screen.getByRole('button'));
      expect(check).toHaveBeenCalledTimes(7);
      expect(screen.getByRole('button').textContent).toBe('30');
    } finally {
      vi.useRealTimers();
    }
  });

  it('in the app: each failed check remounts the 503 page (router.invalidate), the failures still add up to 30 s after five, and a clean load forgets them', async () => {
    const { createFakeBootstrap } = await import('../../app/session/fake');
    const inner = createFakeBootstrap({ snapshot: snapshotWithRole('owner') });
    let loads = 0;
    let failing = true;
    const bootstrap = {
      load: (signal: AbortSignal) => { loads += 1; return failing ? Promise.reject(new ApiError({ code: 'unavailable', status: 503, message: 'x' })) : inner.load(signal); },
      loadOnCall: (...args: Parameters<typeof inner.loadOnCall>) => inner.loadOnCall(...args),
    };
    const heading = (): HTMLElement => screen.getByRole('heading', { name: 'Dozor сейчас не отвечает' });
    // the clock of the page is fake from the start (its timers are made at mount); it still runs, so the app boots as usual
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'], shouldAdvanceTime: true });
    try {
      await renderApp({ path: '/incidents', boot: { bootstrap } });
      expect(await screen.findByRole('heading', { level: 1, name: 'Dozor сейчас не отвечает' })).toBeTruthy();
      expect(screen.getByText('Скорее всего, это ненадолго. Страница проверит сама через 0:10')).toBeTruthy();
      for (let i = 1; i <= 5; i += 1) {
        const before = heading();
        const loaded = loads;
        await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
        await vi.waitFor(() => { expect(loads).toBe(loaded + 1); });
        // the errored match went pending and back: a new page, not the old one ticking on
        await vi.waitFor(() => { expect(heading()).not.toBe(before); });
      }
      expect(screen.getByText('Скорее всего, это ненадолго. Страница проверит сама через 0:30')).toBeTruthy();
      const loaded = loads;
      await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
      expect(loads).toBe(loaded);
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      await vi.waitFor(() => { expect(loads).toBe(loaded + 1); });
      expect(failedChecksOf('/incidents')).toBe(6);
      // Dozor is back: the next check opens the page, and the address forgets its failures
      failing = false;
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      await vi.waitFor(() => { expect(screen.queryByRole('heading', { name: 'Dozor сейчас не отвечает' })).toBeNull(); });
      await vi.waitFor(() => { expect(failedChecksOf('/incidents')).toBe(0); });
    } finally {
      vi.useRealTimers();
    }
    takeUnexpectedErrors();
  });
});

describe('X8 a new version: reload once, never a loop', () => {
  const memory = (): Pick<Storage, 'getItem' | 'setItem'> => {
    const m = new Map<string, string>();
    return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => { m.set(k, v); } };
  };
  afterEach(() => { resetReloadState(); });

  it('the first missing chunk reloads, the second within the window shows the page', () => {
    const storage = memory();
    const reload = vi.fn();
    expect(reloadOnce({ dirty: false, storage, reload, online: true, now: 1_000 })).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
    resetReloadState();
    // after the reload the same file is still missing: no second reload
    expect(reloadOnce({ dirty: false, storage, reload, online: true, now: 5_000 })).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
    // a later release may reload again
    expect(reloadOnce({ dirty: false, storage, reload, online: true, now: 5_000 + RELOAD_WINDOW_MS })).toBe(true);
  });

  it('never with an unsaved form, without network, or without storage to remember it', () => {
    const reload = vi.fn();
    expect(reloadOnce({ dirty: true, storage: memory(), reload, online: true })).toBe(false);
    expect(reloadOnce({ dirty: false, storage: memory(), reload, online: false })).toBe(false);
    expect(reloadOnce({ dirty: false, storage: null, reload, online: true })).toBe(false);
    const broken = { getItem: () => { throw new Error('blocked'); }, setItem: () => undefined };
    expect(reloadOnce({ dirty: false, storage: broken, reload, online: true })).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });

  it('an unsaved form: a leave guard of the router, or a field being typed into', () => {
    expect(hasUnsavedForm({ _getBlockers: () => [{ enableBeforeUnload: () => true }] })).toBe(true);
    expect(hasUnsavedForm({ _getBlockers: () => [{ enableBeforeUnload: () => false }] })).toBe(false);
    const input = document.createElement('input');
    document.body.append(input);
    input.focus();
    expect(hasUnsavedForm(null)).toBe(false);
    input.value = 'draft';
    expect(hasUnsavedForm(null)).toBe(true);
    input.remove();
  });

  it('the route import: a missing chunk becomes the update page when it may not reload; other failures pass', async () => {
    sessionStorage.setItem(RELOAD_KEY, String(Date.now()));
    const chunk = guardImport(() => Promise.reject(new TypeError('Failed to fetch dynamically imported module: /assets/x.js')), () => false);
    await expect(chunk()).rejects.toBeInstanceOf(UpdateRequiredError);
    const other = guardImport(() => Promise.reject(new Error('boom')), () => false);
    await expect(other()).rejects.toThrow('boom');
    sessionStorage.removeItem(RELOAD_KEY);
  });

  it('a screen whose code is gone after a release shows the update page inside the shell', async () => {
    const goneMessages = defineMessages('gone', { ru: { title: 'Пропало' }, en: { title: 'Gone' } });
    sessionStorage.setItem(RELOAD_KEY, String(Date.now()));
    try {
      await renderProbe(null, role('viewer'), {
        boot: {
          loaders: {
            ...probeLoaders,
            '/src/features/gone/feature.ts': () =>
              Promise.resolve({
                default: defineFeature({
                  id: 'gone',
                  i18n: [goneMessages],
                  routes: [{ id: 'gone.page', path: '/gone', access: { kind: 'role', minRole: 'viewer' }, title: goneMessages.ref('title'), component: () => Promise.reject(new TypeError('Failed to fetch dynamically imported module: /assets/gone-1.js')) }],
                }),
              }),
          },
        },
        path: '/gone',
      });
      expect(await screen.findByRole('heading', { name: 'Вышла новая версия' })).toBeTruthy();
      expect(screen.getByRole('navigation', { name: 'Основное меню' })).toBeTruthy();
      await waitFor(() => { expect(document.title).toBe('Вышла новая версия · Dozor'); });
    } finally {
      sessionStorage.removeItem(RELOAD_KEY);
    }
  });
});

describe('X8 banners', () => {
  it('offline banner: only without a network, with the time of the data, announced politely, with a retry', async () => {
    const retry = vi.fn();
    await renderProbe(<div data-testid="own"><OfflineBanner dataAt="2026-12-02T09:32:00Z" onRetry={retry} /></div>, role('viewer'));
    await screen.findByRole('heading', { name: 'Проба' });
    const own = within(screen.getByTestId('own'));
    expect(own.queryByText(/Нет связи/)).toBeNull();
    setOnline(false);
    const banner = await own.findByText(/Нет связи · данные на/);
    expect(banner.closest('[role="status"]')).not.toBeNull();
    expect(own.getByText(/Изменения не сохранятся/)).toBeTruthy();
    fireEvent.click(own.getByRole('button', { name: 'Повторить' }));
    expect(retry).toHaveBeenCalledTimes(1);
    setOnline(true);
    expect(own.queryByText(/Нет связи/)).toBeNull();
  });

  it('agent and channel banners are problems (accent) and follow the plural; an administrator gets the button, an engineer does not', async () => {
    const node = (
      <>
        <NoticeBanner kind="agent" name="dev-box" minutes={14} checks={6} />
        <NoticeBanner kind="channel" name="Дежурные" problem="bot_removed" queued={3} minutes={60} />
        <NoticeBanner kind="secret" name="yc-root-ca" days={20} checks={2} />
        <NoticeBanner kind="updated" version="1.3" text="Исправление ретраев webhook и новые проверки Kafka." />
      </>
    );
    const app = await renderProbe(node, role('admin'));
    const agent = (await screen.findByText('Агент dev-box не на связи 14 мин')).closest('.dz-banner');
    expect(agent?.className).toContain('dz-banner-problem');
    expect(screen.getByText(/6 проверок за ним помечены «нет данных»/)).toBeTruthy();
    const channel = screen.getByText('Telegram не принимает сообщения · Дежурные').closest('.dz-banner');
    expect(channel?.className).toContain('dz-banner-problem');
    // the mockup's text
    expect(screen.getByText('Бота удалили из чата. 3 алерта ждут в очереди и будут погашены через 60 мин.')).toBeTruthy();
    expect(screen.getByText('От него зависят 2 проверки.')).toBeTruthy();
    const secret = screen.getByText('Секрет yc-root-ca истекает через 20 дней').closest('.dz-banner');
    expect(secret?.className).not.toContain('dz-banner-problem');
    expect(within(screen.getByRole('main')).getAllByRole('button').map((b) => b.textContent)).toEqual(['Инструкция', 'Проверить канал', 'Обновить', 'Что нового']);
    fireEvent.click(screen.getByRole('button', { name: 'Инструкция' }));
    await waitFor(() => { expect(path(app)).toBe('/agents'); });
    cleanup();

    await renderProbe(node, role('engineer'));
    await screen.findByText('Агент dev-box не на связи 14 мин');
    expect(within(screen.getByRole('main')).getAllByRole('button').map((b) => b.textContent)).toEqual(['Что нового']);
    expect(within(screen.getByText(/Секрет yc-root-ca/).closest('.dz-banner') as HTMLElement).queryByRole('button')).toBeNull();
  });
});

describe('X8 banners: what the signals of the API can say', () => {
  it('an agent without a count of checks, hours and days of an outage; an expired secret and one no check uses', async () => {
    await renderProbe(
      <>
        <NoticeBanner kind="agent" name="a" minutes={0} checks={null} />
        <NoticeBanner kind="agent" name="b" minutes={60} checks={1} />
        <NoticeBanner kind="agent" name="c" minutes={24 * 60} checks={0} />
        <NoticeBanner kind="agent" name="d" minutes={-5} checks={null} />
        <NoticeBanner kind="secret" name="old" days={0} checks={0} />
        <NoticeBanner kind="secret" name="soon" days={1} checks={5} />
      </>,
      role('viewer'),
    );
    expect(await screen.findByText('Агент a не на связи 0 мин')).toBeTruthy();
    expect(screen.getAllByText('Проверки за ним помечены «нет данных», алерты по ним не отправляются.')).toHaveLength(2);
    expect(screen.getByText('Агент b не на связи 1 ч')).toBeTruthy();
    expect(screen.getByText(/1 проверка за ним помечена/)).toBeTruthy();
    expect(screen.getByText('Агент c не на связи 1 день')).toBeTruthy();
    expect(screen.getByText('Агент d не на связи 0 мин')).toBeTruthy();
    expect(screen.getByText('Секрет old истёк')).toBeTruthy();
    expect(screen.getByText('Проверки его сейчас не используют.')).toBeTruthy();
    expect(screen.getByText('Секрет soon истекает через 1 день')).toBeTruthy();
    expect(screen.getByText('От него зависят 5 проверок.')).toBeTruthy();
  });

  it('a Telegram channel: the reason per problem kind, a kind of a newer server, and what happens to the queue', async () => {
    const app = await renderProbe(
      <>
        <NoticeBanner kind="channel" name="c1" problem="no_rights" queued={1} minutes={59} />
        <NoticeBanner kind="channel" name="c2" problem="chat_not_found" queued={5} minutes={1} />
        <NoticeBanner kind="channel" name="c3" problem="topic_not_found" queued={0} minutes={null} />
        <NoticeBanner kind="channel" name="c4" problem="chat_migrated" queued={2} minutes={0} />
        <NoticeBanner kind="channel" name="c5" problem="bot_token_invalid" queued={21} minutes={null} />
        <NoticeBanner kind="channel" name="c6" problem="flood_wait" queued={Number.NaN} minutes={Number.NaN} />
        <NoticeBanner kind="channel" name="c7" problem="bot_removed" queued={4} minutes={-3} />
        <NoticeBanner kind="channel" name="c8" problem="bot_removed" queued={-2} minutes={30} />
      </>,
      role('admin'),
    );
    const text = (name: string): string | null | undefined => screen.getByText(`Telegram не принимает сообщения · ${name}`).closest('.dz-banner')?.textContent;
    await screen.findByText('Telegram не принимает сообщения · c1');
    expect(text('c1')).toContain('У бота нет прав писать в чат. 1 алерт ждёт в очереди и будет погашен через 59 мин.');
    expect(text('c2')).toContain('Чат не найден. 5 алертов ждут в очереди и будут погашены через 1 мин.');
    expect(text('c3')).toContain('Тема в чате не найдена. Новые алерты в этот канал не дойдут, пока его не исправят.');
    expect(text('c4')).toContain('Группа стала супергруппой, у чата новый адрес. 2 алерта ждут в очереди и будут погашены в ближайшую минуту.');
    expect(text('c5')).toContain('Токен бота отозван или неверен. 21 алерт ждёт в очереди.');
    expect(text('c6')).toContain('Чат не принимает сообщения бота. Новые алерты в этот канал не дойдут, пока его не исправят.');
    expect(text('c7')).toContain('Бота удалили из чата. 4 алерта ждут в очереди и будут погашены в ближайшую минуту.');
    expect(text('c8')).toContain('Бота удалили из чата. Новые алерты в этот канал не дойдут, пока его не исправят.');
    // every one is a problem with the administrator's button to the notification settings
    expect(within(screen.getByRole('main')).getAllByRole('button', { name: 'Проверить канал' })).toHaveLength(8);
    fireEvent.click(within(screen.getByRole('main')).getAllByRole('button', { name: 'Проверить канал' })[0] as HTMLElement);
    await waitFor(() => { expect(path(app)).toBe('/settings/notifications'); });
  });

  it('a Telegram channel in English', async () => {
    await renderProbe(
      <>
        <NoticeBanner kind="channel" name="ops" problem="bot_removed" queued={1} minutes={60} />
        <NoticeBanner kind="channel" name="dev" problem="no_rights" queued={0} minutes={null} />
      </>,
      { role: 'viewer', locale: 'en' },
    );
    expect(await screen.findByText('Telegram does not accept messages · ops')).toBeTruthy();
    expect(screen.getByText('The bot was removed from the chat. 1 alert waits in the queue and will be dropped in 60 min.')).toBeTruthy();
    expect(screen.getByText('The bot has no right to post in the chat. New alerts will not reach this channel until it is fixed.')).toBeTruthy();
    expect(within(screen.getByRole('main')).queryByRole('button')).toBeNull();
  });
});

describe('mounted in the app', () => {
  it('the shell has a banner slot: the offline banner shows while the browser has no network and goes when it returns', async () => {
    await renderProbe(null, role('owner'));
    await screen.findByRole('heading', { name: 'Проба' });
    expect(screen.queryByText('Нет связи')).toBeNull();
    setOnline(false);
    expect(await screen.findByText('Нет связи')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Повторить' })).toBeTruthy();
    setOnline(true);
    await waitFor(() => { expect(screen.queryByText('Нет связи')).toBeNull(); });
  });

  it('the not-found and forbidden pages of the router are the ErrorScreen of X8 (one wording, no second copy)', async () => {
    await renderApp({ width: 1440, path: '/nowhere', fake: { snapshot: snapshotWithRole('owner') } });
    expect(await screen.findByRole('heading', { name: 'Такой страницы нет' })).toBeTruthy();
    expect(screen.getByText('Возможно, в адресе опечатка или страница переехала')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'На главную' })).toBeTruthy();
    // inside the panel: the menu stays and the page has no top row of its own
    expect(screen.getByRole('navigation', { name: 'Основное меню' })).toBeTruthy();
    expect(document.querySelector('.dze')?.getAttribute('data-in')).toBe('panel');
    await waitFor(() => { expect(document.title).toBe('Страница не найдена · Dozor'); });
  });

  it('the components are reachable by other features through app/public', async () => {
    const pub = await import('../../app/public');
    expect(typeof pub.ListEmpty).toBe('function');
    expect(typeof pub.OfflineBanner).toBe('function');
    expect(typeof pub.NoticeBanner).toBe('function');
    expect(typeof pub.ErrorScreen).toBe('function');
  });
});
