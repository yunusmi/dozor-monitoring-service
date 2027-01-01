// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { defineFeature } from '../features/contract';
import { defineMessages } from '../i18n/messages';
import { useLeaveGuard } from '../public/leave-guard';
import { fixtureLoaders, renderApp, snapshotWithRole, takeUnexpectedErrors } from '../test/helpers';

const incident = '/incidents/INC-42?state=open&env=prod#events';
const owner = snapshotWithRole('owner');
const storageKey = 'dozor.settings.return';

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.removeItem(storageKey);
  expect(takeUnexpectedErrors()).toEqual([]);
});

async function enter() {
  const view = await renderApp({ path: incident, fake: { snapshot: owner }, strictMode: true });
  fireEvent.click(await screen.findByRole('link', { name: 'Настройки' }));
  await screen.findByRole('button', { name: 'Назад в Dozor' });
  return view;
}

it('keeps filters and the anchor across settings sections and a reload, without a misleading logo', async () => {
  const { app, unmount } = await enter();
  const nav = screen.getByRole('navigation', { name: 'Настройки' });
  expect(within(nav).queryByRole('link', { name: 'Настройки' })).toBeNull();
  expect(nav.querySelector('button,a')?.textContent).toBe('Назад в Dozor');
  fireEvent.click(within(nav).getByRole('link', { name: 'Окружения' }));
  await waitFor(() => { expect(app.router.state.location.pathname).toBe('/settings/environments'); });
  const history = app.router.history;
  unmount();
  const reload = await renderApp({ boot: { history }, fake: { snapshot: owner } });
  fireEvent.click(await screen.findByRole('button', { name: 'Назад в Dozor' }));
  await waitFor(() => { expect(reload.app.router.state.location.href).toBe(incident); });
});

it('a direct link in a new tab ignores a copied session and the rail arrow goes to overview', async () => {
  const { unmount } = await enter();
  unmount();
  expect(sessionStorage.getItem(storageKey)).toContain('INC-42');
  const { app } = await renderApp({ width: 834, path: '/settings/members', fake: { snapshot: owner } });
  fireEvent.click(await screen.findByRole('button', { name: 'Назад в Dozor' }));
  await waitFor(() => { expect(app.router.state.location.href).toBe('/'); });
});

it.each(['company', 'environment'])('forgets the address on a change of %s', async (kind) => {
  const { app } = await enter();
  expect(sessionStorage.getItem(storageKey)).toContain('INC-42');
  act(() => {
    if (kind === 'company') app.services.session.select('00000000-0000-4000-8000-0000000000a2', null);
    else app.services.session.select('00000000-0000-4000-8000-0000000000a1', '00000000-0000-4000-8000-0000000000b2');
  });
  await waitFor(() => { expect(sessionStorage.getItem(storageKey)).toBeNull(); });
  if (kind === 'environment') {
    await screen.findByText('Team page');
    fireEvent.click(screen.getByRole('button', { name: 'Назад в Dozor' }));
  }
  await waitFor(() => { expect(app.router.state.location.href).toBe('/'); });
});

it('phone opens a section picker without navigating, then replaces the menu with Back', async () => {
  const { app } = await renderApp({ width: 390, path: incident, fake: { snapshot: owner } });
  fireEvent.click(await screen.findByRole('button', { name: 'Открыть меню' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Настройки' }));
  const menu = await screen.findByRole('navigation', { name: 'Настройки' });
  expect(app.router.state.location.href).toBe(incident);
  expect(document.activeElement).toBe(within(menu).getByRole('button', { name: 'Назад в Dozor' }));
  fireEvent.click(within(menu).getByRole('link', { name: 'Окружения' }));
  const bar = screen.getByRole('banner');
  const back = await within(bar).findByRole('button', { name: 'Назад в Dozor' });
  expect(within(bar).queryByRole('button', { name: 'Открыть меню' })).toBeNull();
  expect(app.router.state.location.pathname).toBe('/settings/environments');
  fireEvent.click(back);
  await waitFor(() => { expect(app.router.state.location.href).toBe(incident); });
});

it('English names, keyboard focus and no empty group for limited admins', async () => {
  const base = snapshotWithRole('admin', { unrestrictedScope: false });
  await renderApp({ path: '/settings/members', fake: { snapshot: { ...base, user: { ...base.user, locale: 'en' } } } });
  const menu = await screen.findByRole('navigation', { name: 'Settings' });
  const back = within(menu).getByRole('button', { name: 'Back to Dozor' });
  back.focus();
  expect(document.activeElement).toBe(back);
  expect(within(menu).getAllByRole('group').map((g) => g.getAttribute('aria-label'))).toEqual(['Team']);
});

function Dirty() {
  const guard = useLeaveGuard(true);
  return guard.status === 'blocked'
    ? <><button onClick={guard.reset}>stay</button><button onClick={guard.proceed}>leave</button></>
    : <p>dirty</p>;
}

it('the normal leave guard can cancel or confirm the return', async () => {
  const messages = defineMessages('dirty', { ru: { title: 'Форма' }, en: { title: 'Form' } });
  const loaders = {
    ...fixtureLoaders,
    '/src/features/dirty/feature.ts': () => Promise.resolve({ default: defineFeature({
      id: 'dirty', i18n: [messages],
      routes: [{ id: 'dirty.page', path: '/settings/dirty', access: { kind: 'signed-in' }, title: messages.ref('title'), component: () => Promise.resolve({ default: Dirty }) }],
    }) }),
  };
  const { app } = await renderApp({ path: incident, fake: { snapshot: owner }, boot: { loaders } });
  await screen.findByTestId('entity');
  await act(async () => { await app.router.navigate({ to: '/settings/dirty' }); });
  await screen.findByText('dirty');
  const back = screen.getByRole('button', { name: 'Назад в Dozor' });
  fireEvent.click(back);
  fireEvent.click(await screen.findByText('stay'));
  expect(app.router.state.location.pathname).toBe('/settings/dirty');
  fireEvent.click(back);
  fireEvent.click(await screen.findByText('leave'));
  await waitFor(() => { expect(app.router.state.location.href).toBe(incident); });
});
