// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { startLoader } from './startup';
import { loaderHtml } from './markup';

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetModules();
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn() }));
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  document.documentElement.removeAttribute('data-panel');
  document.documentElement.removeAttribute('data-panel-loader');
  document.documentElement.removeAttribute('data-no-loader');
  history.replaceState(null, '', '/');
  sessionStorage.clear();
  localStorage.clear();
});

async function start(kind: 'panel' | 'site' = 'site') {
  document.documentElement.toggleAttribute('data-panel', kind === 'panel');
  startLoader();
  document.body.innerHTML = loaderHtml(kind) + '<div id="root"></div>';
  await Promise.resolve();
}

function loader() { return document.querySelector('.dzl'); }

it('uses a scriptless short variant for status and documentation', () => {
  expect(loaderHtml('status', 'en')).toContain('Service status');
  for (const kind of ['status', 'docs'] as const) {
    expect(loaderHtml(kind)).toContain('dzl-short');
    expect(loaderHtml(kind)).not.toMatch(/<script|data-wait|tabindex/);
  }
  expect(loaderHtml('demo')).toContain('Демо');
});

it('remembers a visit and removes the overlay on animation end', async () => {
  await start();
  expect(sessionStorage.getItem('dozor.loader')).toBe('1');
  loader()?.dispatchEvent(Object.assign(new Event('animationend'), { animationName: 'dzl-open' }));
  expect(loader()).toBeNull();
  vi.resetModules();
  await start();
  expect(loader()).toBeNull();
});

// Owner decision 2027-01-01 (over LOADER.md): the opening cannot be skipped.
function tryToSkip() {
  const target = loader();
  target?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  target?.dispatchEvent(new Event('touchstart', { bubbles: true }));
  target?.dispatchEvent(new Event('pointerdown', { bubbles: true }));
  for (const key of ['Escape', 'Enter', ' ']) document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
}

it('has no click, tap or key handler in the inlined script', () => {
  expect(startLoader.toString()).not.toMatch(/click|touch|pointer|keydown|keyup|Escape|Enter/);
});

it('a click, tap, Esc or Enter does not close the site opening before 3.5 seconds', async () => {
  await start();
  tryToSkip();
  expect(loader()).not.toBeNull();
  expect(loader()?.hasAttribute('data-wait')).toBe(false);
  vi.advanceTimersByTime(3000);
  tryToSkip();
  vi.advanceTimersByTime(699);
  expect(loader()).not.toBeNull();
  vi.advanceTimersByTime(1);
  expect(loader()).toBeNull();
});

it('a click, tap, Esc or Enter does not open a ready panel before its minimum', async () => {
  await start('panel');
  document.getElementById('root')?.append(document.createElement('main'));
  await Promise.resolve();
  tryToSkip();
  vi.advanceTimersByTime(2000);
  tryToSkip();
  expect(loader()?.getAttribute('data-wait')).toBe('on');
  vi.advanceTimersByTime(700);
  expect(loader()?.getAttribute('data-wait')).toBe('off');
});

it('a click or a key does not uncover a panel that is still loading', async () => {
  await start('panel');
  tryToSkip();
  vi.advanceTimersByTime(5000);
  tryToSkip();
  expect(loader()?.getAttribute('data-wait')).toBe('on');
});

it.each(['blocked', 'reduced'])('never covers content when %s', async (mode) => {
  if (mode === 'reduced') vi.stubGlobal('matchMedia', () => ({ matches: true }));
  else vi.stubGlobal('sessionStorage', { getItem() { throw Error('disabled'); } });
  await start();
  expect(loader()).toBeNull();
});

it('waits for the panel but makes an incident immediately accessible', async () => {
  history.replaceState(null, '', '/incidents/abc?filter=open');
  await start('panel');
  expect(loader()?.getAttribute('data-wait')).toBe('on');
  document.getElementById('root')?.append(document.createElement('main'));
  await Promise.resolve();
  expect(loader()).toBeNull();
});

it.each(['/incidents', '/incidents/', '/incidents?filter=open'])('the incident list %s keeps the minimum (only /incidents/** drops it)', async (path) => {
  history.replaceState(null, '', path);
  await start('panel');
  document.getElementById('root')?.append(document.createElement('main'));
  await Promise.resolve();
  expect(loader()?.getAttribute('data-wait')).toBe('on');
  vi.advanceTimersByTime(2700);
  expect(loader()?.getAttribute('data-wait')).toBe('off');
});

it('ends the normal opening at 3.5 seconds including the reveal', async () => {
  await start('panel');
  document.getElementById('root')?.append(document.createElement('main'));
  await Promise.resolve();
  vi.advanceTimersByTime(2699);
  expect(loader()?.getAttribute('data-wait')).toBe('on');
  vi.advanceTimersByTime(1);
  expect(loader()?.getAttribute('data-wait')).toBe('off');
  vi.advanceTimersByTime(900);
  expect(loader()).toBeNull();
});

it('announces a slow load and uncovers the startup error even without the app script', async () => {
  localStorage.setItem('dozor.locale', 'en');
  await start('panel');
  expect(document.querySelector('.dzl-note')?.textContent).toBe('Control panel');
  vi.advanceTimersByTime(8000);
  expect(document.querySelector('[role=status]')?.textContent).toBe('Taking longer than usual');
  vi.advanceTimersByTime(7000);
  expect(loader()).toBeNull();
  expect(document.querySelector('[role=alert]')?.textContent).toContain('Refresh the page');
});

it.each(['timeout', 'error'])('reveals a late body after an early %s', async (mode) => {
  document.documentElement.setAttribute('data-panel', '');
  startLoader();
  if (mode === 'timeout') vi.advanceTimersByTime(15000);
  else window.dispatchEvent(new ErrorEvent('error'));
  expect(document.documentElement.hasAttribute('data-no-loader')).toBe(true);
  document.body.innerHTML = loaderHtml('panel') + '<div id="root"></div>';
  await Promise.resolve();
  expect(loader()).toBeNull();
  expect(document.querySelector('[role=alert]')?.textContent).toContain('Обновите страницу');
});
