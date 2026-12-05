import { cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { fixtureLoaders, renderApp, snapshotWithRole, takeUnexpectedErrors } from '../test/helpers';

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

  it('never sends a user with a company there: a role denial stays a denial', async () => {
    const viewer = snapshotWithRole('viewer');
    const { app } = await renderApp({ path: '/settings/members', boot: { loaders }, fake: { snapshot: viewer } });
    expect(await screen.findByText('Нет доступа')).toBeTruthy();
    expect(app.router.state.location.pathname).not.toBe('/onboarding');
    expect(screen.queryByText('У вас пока нет компании')).toBeNull();
  });
});
