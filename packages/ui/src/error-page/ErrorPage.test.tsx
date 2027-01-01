// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ERROR_PAGE_CODE,
  ERROR_PAGE_KINDS,
  ERROR_PAGE_TEXTS,
  ERROR_PAGE_TONE,
  ErrorPage,
  fill,
  formatCountdown,
  parseRetryAfter,
  retryDelaySeconds,
  type ErrorPageKind,
} from './index';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  document.documentElement.removeAttribute('data-no-loader');
});

const DIR = join(process.cwd(), 'src/error-page');
const HANDOFF = join(process.cwd(), '../../design_handoffs/design_handoff_dozor');

const page = (kind: ErrorPageKind, extra: Partial<Parameters<typeof ErrorPage>[0]> = {}) => (
  <ErrorPage kind={kind} title={`title ${kind}`} text={`text ${kind}`} {...extra} />
);

describe('ErrorPage', () => {
  it('renders every kind with a hidden picture, a heading, the text and the bars', () => {
    for (const kind of ERROR_PAGE_KINDS) {
      const { container, unmount } = render(page(kind));
      const root = container.querySelector('.dze');
      expect(root?.getAttribute('data-tone')).toBe(ERROR_PAGE_TONE[kind]);
      expect(container.querySelector('svg.dze-art')?.getAttribute('aria-hidden')).toBe('true');
      expect(screen.getByRole('heading', { level: 1, name: `title ${kind}` })).toBeTruthy();
      expect(screen.getByText(`text ${kind}`)).toBeTruthy();
      expect(container.querySelector('.dze-bars')).toBeTruthy();
      unmount();
    }
  });

  it('the heading takes the focus when the page opens, unless the user is already somewhere', () => {
    render(page('notFound'));
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'title notFound' }));
    cleanup();
    const input = document.createElement('input');
    document.body.append(input);
    input.focus();
    render(page('notFound'));
    expect(document.activeElement).toBe(input);
    input.remove();
  });

  it('inside the panel: no top row, h2 by default; on a screen of its own: the logo and the switch on top', () => {
    const { container, unmount } = render(page('forbidden', { placement: 'panel', topEnd: <button type="button">EN</button> }));
    expect(container.querySelector('.dze')?.getAttribute('data-in')).toBe('panel');
    expect(container.querySelector('.dze-top')).toBeNull();
    expect(screen.getByRole('heading', { level: 2 })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'EN' })).toBeNull();
    unmount();
    const screenPage = render(page('forbidden', { topEnd: <button type="button">EN</button> }));
    expect(screenPage.container.querySelector('.dze-top .dze-logo svg')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'EN' })).toBeTruthy();
  });

  it('a status page can leave the logo out (ER5)', () => {
    const { container } = render(page('notFound', { brand: null }));
    expect(container.querySelector('.dze-logo')?.childNodes.length).toBe(0);
  });

  it('announces once: the live region is filled after the page is in place and does not follow the countdown', () => {
    vi.useFakeTimers();
    const { rerender } = render(page('unavailable', { announce: 'через 0:10' }));
    const status = screen.getByRole('status');
    expect(status.textContent).toBe('');
    act(() => { vi.advanceTimersByTime(200); });
    expect(status.textContent).toBe('через 0:10');
    rerender(page('unavailable', { announce: 'через 0:09' }));
    expect(screen.getByRole('status').textContent).toBe('через 0:10');
  });

  it('takes the opening loader away: no loader before an error page', () => {
    const loader = document.createElement('div');
    loader.className = 'dzl';
    document.body.append(loader);
    render(page('server'));
    expect(document.documentElement.hasAttribute('data-no-loader')).toBe(true);
    expect(document.querySelector('.dzl')).toBeNull();
  });
});

describe('the words of ERRORS.md', () => {
  it('ru and en have the same keys and the same placeholders', () => {
    const ru = ERROR_PAGE_TEXTS.ru as Record<string, string>;
    const en = ERROR_PAGE_TEXTS.en as Record<string, string>;
    expect(Object.keys(en).sort()).toEqual(Object.keys(ru).sort());
    const holes = (s: string): string[] => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1] ?? '').sort();
    for (const key of Object.keys(ru)) expect(holes(en[key] ?? ''), key).toEqual(holes(ru[key] ?? ''));
  });

  it('every heading and text of the table is in ERRORS.md word for word', () => {
    const spec = readFileSync(join(HANDOFF, 'ERRORS.md'), 'utf8');
    const ru = ERROR_PAGE_TEXTS.ru;
    const en = ERROR_PAGE_TEXTS.en;
    const rows: Array<[string, string]> = [
      [ru.notFoundTitle, ru.notFoundText], [ru.forbiddenTitle, ru.forbiddenText], [ru.signedOutTitle, ru.signedOutText],
      [ru.goneTitle, ru.goneText], [ru.serverTitle, ru.serverText], [ru.offlineTitle, ru.offlineText], [ru.updateTitle, ru.updateText],
      [en.notFoundTitle, en.notFoundText], [en.forbiddenTitle, en.forbiddenText], [en.signedOutTitle, en.signedOutText],
      [en.goneTitle, en.goneText], [en.serverTitle, en.serverText], [en.offlineTitle, en.offlineText], [en.updateTitle, en.updateText],
    ];
    for (const [title, text] of rows) expect(spec).toContain(`${title}. ${text}`);
    for (const [title, text] of [[ru.rateLimitedTitle, ru.rateLimitedText], [ru.unavailableTitle, ru.unavailableText], [en.rateLimitedTitle, en.rateLimitedText], [en.unavailableTitle, en.unavailableText]] as const) {
      expect(spec).toContain(`${title}. ${text}`);
    }
    expect(spec).toContain(`${ru.maintenanceTitle}. ${fill(ru.maintenanceText, { time: '15:30' })}`);
    expect(spec).toContain(`${en.maintenanceTitle}. ${fill(en.maintenanceText, { time: '15:30' })}`);
    for (const s of [ru.notFoundIncidentTitle, ru.notFoundIncidentText, ru.notFoundStatusTitle, ru.notFoundStatusText, ru.actionIncidents, ru.actionRequestNew, en.actionRequestNew, en.notFoundIncidentText]) {
      expect(spec).toContain(s);
    }
  });

  it('codes of the footer follow the table', () => {
    expect(ERROR_PAGE_CODE).toMatchObject({ notFound: 404, forbidden: 403, signedOut: 401, gone: 410, rateLimited: 429, server: 500, unavailable: 503 });
    expect([ERROR_PAGE_CODE.maintenance, ERROR_PAGE_CODE.offline, ERROR_PAGE_CODE.update]).toEqual([null, null, null]);
  });

  it('red only for a real failure, yellow for planned work', () => {
    const bad = ERROR_PAGE_KINDS.filter((k) => ERROR_PAGE_TONE[k] === 'bad');
    expect(bad.sort()).toEqual(['server', 'unavailable']);
    expect(ERROR_PAGE_KINDS.filter((k) => ERROR_PAGE_TONE[k] === 'warn')).toEqual(['maintenance']);
  });
});

describe('countdowns', () => {
  it('503: every 10 s, after five failures every 30 s', () => {
    expect([0, 1, 2, 3, 4, 5, 6, 20].map(retryDelaySeconds)).toEqual([10, 10, 10, 10, 10, 30, 30, 30]);
  });

  it('formats like the mockup', () => {
    expect([20, 10, 9.2, 65, 0, -3].map(formatCountdown)).toEqual(['0:20', '0:10', '0:10', '1:05', '0:00', '0:00']);
  });

  it('Retry-After: seconds or an HTTP date, clamped, with a default', () => {
    const now = Date.parse('2027-01-01T12:00:00Z');
    expect(parseRetryAfter('7', now)).toBe(7);
    expect(parseRetryAfter('0', now)).toBe(1);
    expect(parseRetryAfter('999999', now)).toBe(3600);
    expect(parseRetryAfter('Fri, 01 Jan 2027 12:00:30 GMT', now)).toBe(30);
    expect(parseRetryAfter(null, now)).toBe(20);
    expect(parseRetryAfter('soon', now)).toBe(20);
  });
});

describe('the shared part stays free of the app', () => {
  it('no router, no fetch, no query client', () => {
    for (const name of readdirSync(DIR).filter((n) => /\.tsx?$/.test(n) && !n.includes('.test.'))) {
      const code = readFileSync(join(DIR, name), 'utf8');
      expect(code, name).not.toMatch(/@tanstack|fetch\(|XMLHttpRequest|WebSocket/);
    }
  });

  it('colours: the status tokens and the theme tokens, no colour of its own except the fallbacks of the status tokens', () => {
    const css = readFileSync(join(DIR, 'error-page.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    expect(css).toContain('var(--color-danger,');
    expect(css).toContain('var(--color-warning,');
    const hex = [...css.matchAll(/#[0-9a-f]{3,8}\b/gi)].map((m) => m[0].toLowerCase());
    // the mask colour (#000) and the four fallbacks of designs/dozor-theme.css
    expect([...new Set(hex)].sort()).toEqual(['#000', '#b72a37', '#b87700', '#f0616d', '#f2b544']);
  });
});
