import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { renderProbe } from './probe.test-utils';

beforeEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute('data-theme');
});
afterEach(() => {
  cleanup();
  expect(takeUnexpectedErrors()).toEqual([]);
});

const OWNER = { role: 'owner', unrestrictedScope: true };
const urlOf = (url: string | URL | Request): string => (typeof url === 'string' ? url : url instanceof URL ? url.href : url.url);
const answer = (items: unknown[]): Response => new Response(JSON.stringify({ items }), { status: 200 });
const GATE = { type: 'service', id: 'x1', title: 'gate-x', hint: 'production' };

async function openPalette(boot: Parameters<typeof renderProbe>[2]) {
  const app = await renderProbe(null, OWNER, boot);
  await screen.findByRole('heading', { level: 1 });
  fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
  const input = await screen.findByRole<HTMLInputElement>('combobox', { name: 'Что вы ищете' });
  return { app, input };
}

describe('X6: entity results inside the Ctrl+K palette', () => {
  it('shows the found entities under a group heading before the commands, and opens one', async () => {
    const { app, input } = await openPalette({ boot: { fetch: () => Promise.resolve(answer([GATE])) } });
    fireEvent.change(input, { target: { value: 'поиск' } });
    const row = await screen.findByRole('option', { name: /^gate-x/ }, { timeout: 3000 });
    // X6: the found entities come first, in named groups, the first one is active; the commands follow under their own heading
    expect(screen.getByRole('group', { name: 'Сервисы' })).toBeTruthy();
    expect(screen.getByRole('group', { name: 'Команды' })).toBeTruthy();
    const options = screen.getAllByRole('option');
    expect(options[0]).toBe(row);
    expect(row.getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('combobox', { name: 'Что вы ищете' }).getAttribute('aria-activedescendant')).toBe(row.id);
    expect(row.textContent).toContain('production');
    fireEvent.click(row);
    await waitFor(() => { expect(app.app.router.state.location.pathname).toBe('/services/x1'); });
    expect(screen.queryByRole('combobox', { name: 'Что вы ищете' })).toBeNull();
  });

  it('asks nothing for an empty field, and lists only commands then', async () => {
    const calls: string[] = [];
    const { input } = await openPalette({ boot: { fetch: (url) => { calls.push(urlOf(url)); return Promise.resolve(answer([])); } } });
    expect(input.value).toBe('');
    await act(async () => { await new Promise((r) => setTimeout(r, 300)); });
    expect(calls.filter((c) => c.includes('/search'))).toEqual([]);
  });

  it('a click on a row of an older query does nothing while the new answer is pending (like Enter)', async () => {
    let calls = 0;
    const fetchFake = (url: string | URL | Request): Promise<Response> => {
      if (!urlOf(url).includes('/search')) return Promise.resolve(answer([]));
      calls += 1;
      return calls === 1 ? Promise.resolve(answer([GATE])) : new Promise<Response>(() => undefined);
    };
    const { app, input } = await openPalette({ boot: { fetch: fetchFake } });
    fireEvent.change(input, { target: { value: 'gate' } });
    const row = await screen.findByRole('option', { name: /^gate-x/ }, { timeout: 3000 });
    // typing on: the old rows stay on screen, the answer for the new text never arrives
    fireEvent.change(input, { target: { value: 'gate-' } });
    expect(screen.getByRole('option', { name: /^gate-x/ }).getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(row);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(app.app.router.state.location.pathname).toBe('/probe');
    expect(screen.getByRole('combobox', { name: 'Что вы ищете' })).toBeTruthy();
  });

  it('a failed search is said in the status line, the commands stay', async () => {
    const { input } = await openPalette({ boot: { fetch: () => Promise.resolve(new Response('{}', { status: 400 })) } });
    fireEvent.change(input, { target: { value: 'zzz' } });
    expect(await screen.findByText('Поиск по данным недоступен', {}, { timeout: 4000 })).toBeTruthy();
  });
});

describe('a failing palette search never takes the shell down', () => {
  async function withLoader(load: () => Promise<unknown>) {
    const { probeLoaders } = await import('./probe.test-utils');
    const real = probeLoaders['/src/features/search/feature.ts'];
    if (real === undefined) throw new Error('fixture');
    const loaders = {
      ...probeLoaders,
      '/src/features/search/feature.ts': async () => {
        const mod = (await real()) as { default: Record<string, unknown> };
        return { default: { ...mod.default, paletteSearch: load } };
      },
    };
    return renderProbe(null, OWNER, { boot: { loaders, fetch: () => Promise.resolve(answer([])) } });
  }
  async function open() {
    await screen.findByRole('heading', { name: 'Проба' });
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    return screen.findByRole<HTMLInputElement>('combobox', { name: 'Что вы ищете' });
  }

  it('a chunk that fails to load is a failed search in the status line; the page and the commands stay; the next opening asks again', async () => {
    let calls = 0;
    await withLoader(() => {
      calls += 1;
      return calls === 1 ? Promise.reject(new Error('chunk 404')) : import('./PaletteSearch');
    });
    const input = await open();
    fireEvent.change(input, { target: { value: 'gate' } });
    expect(await screen.findByText('Поиск по данным недоступен')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Проба' })).toBeTruthy();
    fireEvent.keyDown(input, { key: 'Escape' });
    await waitFor(() => { expect(screen.queryByRole('combobox', { name: 'Что вы ищете' })).toBeNull(); });
    const again = await open();
    fireEvent.change(again, { target: { value: 'gate' } });
    await waitFor(() => { expect(calls).toBe(2); });
    await waitFor(() => { expect(screen.queryByText('Поиск по данным недоступен')).toBeNull(); }, { timeout: 4000 });
    // the failure was reported to the error monitoring, once it was caught
    expect(takeUnexpectedErrors().some((e) => e instanceof Error && e.message === 'chunk 404')).toBe(true);
  });

  it('a provider that throws while rendering, or has no default export, is the same failed search', async () => {
    const Boom = (): never => { throw new Error('provider exploded'); };
    await withLoader(() => Promise.resolve({ default: Boom }));
    const input = await open();
    fireEvent.change(input, { target: { value: 'gate' } });
    expect(await screen.findByText('Поиск по данным недоступен')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Проба' })).toBeTruthy();
    expect(takeUnexpectedErrors().some((e) => e instanceof Error && e.message === 'provider exploded')).toBe(true);
    cleanup();
    await withLoader(() => Promise.resolve({}));
    const input2 = await open();
    fireEvent.change(input2, { target: { value: 'gate' } });
    expect(await screen.findByText('Поиск по данным недоступен')).toBeTruthy();
    expect(takeUnexpectedErrors().length).toBeGreaterThan(0);
  });
});
