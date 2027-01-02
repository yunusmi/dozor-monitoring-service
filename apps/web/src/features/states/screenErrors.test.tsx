import type { QueryClient } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, NetworkError, TimeoutError, type ApiErrorCode } from '../../app/api/errors';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import type * as OnCallModel from '../oncall/model';
import { createFakeOnCallSource, SAMPLE_PEOPLE, SAMPLE_SCHEDULES } from '../oncall/fake';
import { renderOnCall } from '../oncall/harness.test-utils';
import { createFakeOverviewSource, SAMPLE_OVERVIEW } from '../overview/fake';
import { OverviewView } from '../overview/OverviewPage';
import { createFakeDesktopApi, createFakeProfileSource, SAMPLE_ME } from '../profile/fake';
import { ProfileView } from '../profile/ProfilePage';
import { renderProbe } from '../search/probe.test-utils';
import { createFakeStatusPages, SAMPLE_PAGES } from '../status/fake';
import { mount as mountStatus } from '../status/harness.test-utils';
import { StatusView } from '../status/StatusPage';
import { createFakeNoticeSource } from './fakeNotices';

// The on-call rows fail on demand (T-563 item 3); otherwise the real computation.
const rowsFailure = vi.hoisted(() => ({ error: null as Error | null }));
vi.mock('../oncall/model', async (importOriginal) => {
  const actual = await importOriginal<typeof OnCallModel>();
  return {
    ...actual,
    computeRows: (...args: Parameters<typeof actual.computeRows>) => {
      if (rowsFailure.error !== null) throw rowsFailure.error;
      return actual.computeRows(...args);
    },
  };
});

// T-563: a screen of the panel passes the failure itself to ErrorScreen, so the page follows it (ERRORS.md): a 429 waits, a 502-504 or
// a lost server checks by itself, no network waits for it, a missing chunk is a new version, and only a real 500 carries the phrase
// about checks and alerts. One screen (the overview) goes through every kind; the source scan below keeps the other screens honest.

const PHRASE = 'Проверки и алерты работают отдельно';

let online = true;

beforeEach(() => {
  online = true;
  rowsFailure.error = null;
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => online });
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  expect(takeUnexpectedErrors()).toEqual([]);
});

async function failWith(error: Error): Promise<void> {
  const source = createFakeOverviewSource(SAMPLE_OVERVIEW, { fail: () => error });
  await renderProbe(<OverviewView source={source} notices={createFakeNoticeSource()} now={() => Date.parse('2026-12-03T03:26:02Z')} />, { role: 'owner', unrestrictedScope: true });
}

const apiError = (status: number, code: ApiErrorCode): ApiError => new ApiError({ code, status, message: 'x' });

describe('T-563: the overview shows the page its failure deserves', () => {
  it('500: the server page with the phrase about checks and alerts', async () => {
    await failWith(apiError(500, 'internal'));
    expect(await screen.findByRole('heading', { level: 2, name: 'Что-то сломалось у нас' }, { timeout: 9000 })).toBeTruthy();
    expect(screen.getByText(new RegExp(PHRASE))).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Повторить' })).toBeTruthy();
  }, 15000);

  it.each([[502, 'unknown_code'], [503, 'unavailable'], [504, 'unknown_code']] as const)('%i: the unavailable page, never the phrase', async (status, code) => {
    await failWith(apiError(status, code));
    expect(await screen.findByRole('heading', { level: 2, name: 'Dozor сейчас не отвечает' }, { timeout: 9000 })).toBeTruthy();
    expect(screen.queryByText(new RegExp(PHRASE))).toBeNull();
    expect(screen.getByRole('button', { name: 'Проверить сейчас' })).toBeTruthy();
  }, 15000);

  it.each([['a network error', () => new NetworkError(new TypeError('Failed to fetch'))], ['a timeout', () => new TimeoutError(10000)]] as const)(
    'online and %s: the server does not answer, the unavailable page',
    async (_, make) => {
      await failWith(make());
      expect(await screen.findByRole('heading', { level: 2, name: 'Dozor сейчас не отвечает' }, { timeout: 9000 })).toBeTruthy();
      expect(screen.queryByText(new RegExp(PHRASE))).toBeNull();
    },
    15000,
  );

  it('429: the rate-limited page with the wait', async () => {
    await failWith(apiError(429, 'rate_limited'));
    expect(await screen.findByRole('heading', { level: 2, name: 'Слишком много запросов' }, { timeout: 9000 })).toBeTruthy();
    expect(screen.queryByText(new RegExp(PHRASE))).toBeNull();
  }, 15000);

  it('no network: the offline page', async () => {
    online = false;
    act(() => { window.dispatchEvent(new Event('offline')); });
    await failWith(new NetworkError(new TypeError('Failed to fetch')));
    expect(await screen.findByRole('heading', { level: 2, name: 'Нет интернета' }, { timeout: 9000 })).toBeTruthy();
    expect(screen.queryByText(new RegExp(PHRASE))).toBeNull();
  }, 15000);

  it('a missing chunk of the release: the update page', async () => {
    await failWith(new TypeError('Failed to fetch dynamically imported module: /assets/a.js'));
    expect(await screen.findByRole('heading', { level: 2, name: 'Вышла новая версия' }, { timeout: 9000 })).toBeTruthy();
    expect(screen.queryByText(new RegExp(PHRASE))).toBeNull();
  }, 15000);
});

/** Refetches every query and waits until one of them has settled as failed (its retries spent). */
async function refreshFails(client: QueryClient): Promise<void> {
  act(() => { void client.invalidateQueries(); });
  await waitFor(() => { expect(client.getQueryCache().getAll().some((q) => q.state.status === 'error' && q.state.fetchStatus === 'idle')).toBe(true); }, { timeout: 9000 });
}

describe('T-563: a failed refresh keeps the form and its draft', () => {
  it('profile: the settings form stays with the edited name', async () => {
    let broken = false;
    const source = createFakeProfileSource(SAMPLE_ME, { fail: (action) => (broken && action === 'me' ? apiError(500, 'internal') : null) });
    const app = await renderProbe(<ProfileView source={source} desktop={createFakeDesktopApi('default')} />, { role: 'owner', unrestrictedScope: true });
    const name = await screen.findByRole<HTMLInputElement>('textbox', { name: 'Имя' });
    fireEvent.change(name, { target: { value: 'Черновик имени' } });
    broken = true;
    await refreshFails(app.app.queryClient);
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Имя' }).value).toBe('Черновик имени');
    expect(screen.queryByRole('heading', { name: 'Что-то сломалось у нас' })).toBeNull();
  }, 20000);

  it('status page: the editor stays with the unpublished name', async () => {
    let broken = false;
    const source = createFakeStatusPages(SAMPLE_PAGES, { fail: (action) => (broken && action === 'list' ? apiError(500, 'internal') : null) });
    const app = await mountStatus(<StatusView source={source} />, { role: 'owner' });
    const name = await screen.findByRole<HTMLInputElement>('textbox', { name: 'Название' });
    fireEvent.change(name, { target: { value: 'Черновик страницы' } });
    broken = true;
    await refreshFails(app.app.queryClient);
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Название' }).value).toBe('Черновик страницы');
    expect(screen.queryByRole('heading', { name: 'Что-то сломалось у нас' })).toBeNull();
  }, 20000);
});

describe('T-563: the on-call rows that cannot be computed', () => {
  it('show the 500 page, are reported once, and «Повторить» computes them again', async () => {
    const failure = new Error('rows exploded');
    rowsFailure.error = failure;
    const clock = () => Date.parse('2026-12-03T09:00:00Z');
    await renderOnCall(createFakeOnCallSource(SAMPLE_SCHEDULES, SAMPLE_PEOPLE, { now: clock }), { role: 'owner' }, clock);
    expect(await screen.findByRole('heading', { level: 2, name: 'Что-то сломалось у нас' })).toBeTruthy();
    expect(takeUnexpectedErrors()).toEqual([failure]);
    rowsFailure.error = null;
    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
    expect(await screen.findByRole('list', { name: 'Итог' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Что-то сломалось у нас' })).toBeNull();
  }, 20000);
});

describe('T-563: no screen of the panel shows the 500 page without its failure', () => {
  it('every ErrorScreen of kind "server" in the features passes `error`', () => {
    const files = import.meta.glob<string>('../**/*.tsx', { query: '?raw', import: 'default', eager: true });
    const bare: string[] = [];
    for (const [file, text] of Object.entries(files)) {
      if (file.endsWith('.test.tsx') || file.startsWith('../states/')) continue;
      for (const tag of text.match(/<ErrorScreen\b[\s\S]*?\/>/g) ?? []) {
        if (/kind="server"/.test(tag) && !/\berror=\{/.test(tag)) bare.push(`${file}: ${tag}`);
      }
    }
    expect(Object.keys(files).length).toBeGreaterThan(10);
    expect(bare).toEqual([]);
  });
});
