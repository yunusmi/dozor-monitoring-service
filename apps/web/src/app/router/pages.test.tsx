import { cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fixtureLoaders, renderApp, snapshotWithRole, takeUnexpectedErrors } from '../test/helpers';
import { ForbiddenError } from './guards';

afterEach(() => {
  cleanup();
  takeUnexpectedErrors();
});

// the real onboarding feature next to the fixtures: the redirect needs the route to exist
const loaders = { ...fixtureLoaders, ...import.meta.glob('../../features/onboarding/feature.ts') };
const owner = snapshotWithRole('owner');

describe('ForbiddenPage: users without a company', () => {
  it('sends a signed-in user without a company to /onboarding', async () => {
    const { app } = await renderApp({ path: '/incidents', boot: { loaders }, fake: { snapshot: { user: owner.user, companies: [] } } });
    await waitFor(() => { expect(app.router.state.location.pathname).toBe('/onboarding'); });
  });

  it('a direct visit of a role page (a reload) is redirected by the guard: no ForbiddenError, no "no access" screen (T-375 D4, T-374)', async () => {
    const logged: unknown[] = [];
    const error = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { logged.push(...args); });
    const warn = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { logged.push(...args); });
    try {
      const { app } = await renderApp({ path: '/incidents', boot: { loaders }, fake: { snapshot: { user: owner.user, companies: [] } } });
      await waitFor(() => { expect(app.router.state.location.pathname).toBe('/onboarding'); });
      expect(screen.queryByText('Нет доступа')).toBeNull();
      expect(logged.filter((x) => x instanceof ForbiddenError || /ForbiddenError|forbidden/.test(String(x)))).toEqual([]);
      expect(app.router.state.matches.some((m) => m.error instanceof ForbiddenError)).toBe(false);
    } finally {
      error.mockRestore();
      warn.mockRestore();
    }
  });

  it('never sends a user with a company there: a role denial stays a denial', async () => {
    const viewer = snapshotWithRole('viewer');
    const { app } = await renderApp({ path: '/settings/members', boot: { loaders }, fake: { snapshot: viewer } });
    expect(await screen.findByText('Нет доступа')).toBeTruthy();
    expect(app.router.state.location.pathname).not.toBe('/onboarding');
    expect(screen.queryByText('У вас пока нет компании')).toBeNull();
  });
});
