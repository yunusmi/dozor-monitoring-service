// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanup, screen, within } from '@testing-library/react';
import { Siren } from '@phosphor-icons/react/dist/ssr/Siren';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defineFeature } from '../features/contract';
import type { ModuleLoaders } from '../features/registry';
import { defineMessages } from '../i18n/messages';
import { renderApp, takeUnexpectedErrors } from '../test/helpers';

afterEach(() => {
  cleanup();
  expect(takeUnexpectedErrors()).toEqual([]);
});
beforeEach(() => { localStorage.clear(); });

const m = defineMessages('badge-probe', { ru: { title: 'Инциденты' }, en: { title: 'Incidents' } });

function loaders(badge: () => number | { count: number; capped: boolean } | undefined): ModuleLoaders {
  return {
    '/src/features/badge-probe/feature.ts': () =>
      Promise.resolve({
        default: defineFeature({
          id: 'badge-probe',
          i18n: [m],
          routes: [{ id: 'badge-probe.page', path: '/probe', access: { kind: 'signed-in' }, title: m.ref('title'), component: () => Promise.resolve({ default: () => null }) }],
          navigation: [{ id: 'badge-probe.nav', section: 'product', label: m.ref('title'), icon: Siren, to: '/probe', order: 1, useBadge: badge }],
        }),
      }),
  };
}

const open = (badge: () => number | { count: number; capped: boolean } | undefined, width: number) => renderApp({ path: '/probe', width, boot: { loaders: loaders(badge) } });

describe('shell nav badge: a capped count shows N+', () => {
  it('sidebar: a plain number as before, a capped one as 400+ with a name that says "at least"', async () => {
    await open(() => 3, 1440);
    expect(within(await screen.findByRole('navigation', { name: 'Основное меню' })).getByText('3')).toBeTruthy();
    cleanup();
    await open(() => ({ count: 400, capped: true }), 1440);
    const nav = await screen.findByRole('navigation', { name: 'Основное меню' });
    expect(within(nav).getByText('400+')).toBeTruthy();
    expect(nav.textContent).toContain('не меньше 400 новых');
  });

  it('a count that is not capped through the object form shows the plain number', async () => {
    await open(() => ({ count: 7, capped: false }), 1440);
    expect(within(await screen.findByRole('navigation', { name: 'Основное меню' })).getByText('7')).toBeTruthy();
  });

  it('rail: the dot, with "at least N new" in the name', async () => {
    await open(() => ({ count: 400, capped: true }), 834);
    const rail = await screen.findByRole('navigation', { name: 'Меню (узкая панель)' });
    expect(within(rail).getByRole('link', { name: 'Инциденты, не меньше 400 новых' }).querySelector('.dz-rail-dot')).not.toBeNull();
  });

  it('zero, a negative or a non-finite count shows nothing, capped or not', async () => {
    for (const bad of [{ count: 0, capped: true }, { count: Number.NaN, capped: true }, -1, undefined]) {
      await open(() => bad, 1440);
      expect((await screen.findByRole('navigation', { name: 'Основное меню' })).textContent).not.toMatch(/\d/);
      cleanup();
    }
  });
});

describe('index.html', () => {
  it('sends no Referer: reset and invite links carry a token in the address (T-036 review)', () => {
    const html = readFileSync(join(process.cwd(), 'index.html'), 'utf8');
    expect(html).toMatch(/<meta\s+name="referrer"\s+content="no-referrer"\s*\/>/);
  });
});
