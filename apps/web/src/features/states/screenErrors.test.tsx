import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, NetworkError, TimeoutError, type ApiErrorCode } from '../../app/api/errors';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { createFakeOverviewSource, SAMPLE_OVERVIEW } from '../overview/fake';
import { OverviewView } from '../overview/OverviewPage';
import { renderProbe } from '../search/probe.test-utils';
import { createFakeNoticeSource } from './fakeNotices';

// T-563: a screen of the panel passes the failure itself to ErrorScreen, so the page follows it (ERRORS.md): a 429 waits, a 502-504 or
// a lost server checks by itself, no network waits for it, a missing chunk is a new version, and only a real 500 carries the phrase
// about checks and alerts. One screen (the overview) goes through every kind; the source scan below keeps the other screens honest.

const PHRASE = 'Проверки и алерты работают отдельно';

let online = true;

beforeEach(() => {
  online = true;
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

describe('T-563: no screen of the panel shows the 500 page without its failure', () => {
  it('every ErrorScreen of kind "server" in the features passes `error`', () => {
    const files = import.meta.glob<string>('../*/*.tsx', { query: '?raw', import: 'default', eager: true });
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
