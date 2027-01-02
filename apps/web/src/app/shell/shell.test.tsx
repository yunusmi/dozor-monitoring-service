import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryHistory } from '@tanstack/react-router';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { createApp } from '../boot';
import type { PaletteSearchProps } from '../features/contract';
import { appMessages } from '../i18n/app-messages';
import { setErrorSink } from '../report';
import { createFakeBootstrap } from '../session/fake';
import { fixtureLoaders, installViewport, renderApp, snapshotWithRole, takeUnexpectedErrors, type TestApp } from '../test/helpers';

afterEach(() => {
  cleanup();
  // a survived error is still an error: only what the flaky fixture throws on purpose may have been reported
  expect(takeUnexpectedErrors()).toEqual([]);
});
beforeEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute('data-theme');
  document.title = '';
});

const owner = snapshotWithRole('owner');

async function app(width: number, path = '/incidents', snapshot = owner): Promise<TestApp> {
  const result = await renderApp({ width, path, fake: { snapshot } });
  await screen.findByRole('heading', { level: 1 });
  return result;
}

describe('three layouts chosen by matchMedia (README "Оболочки экранов", W1-W4)', () => {
  it('>= 1200px: the sidebar with company/environment, menu, on-call and no rail, no top bar', async () => {
    await app(1440);
    const nav = screen.getByRole('navigation', { name: 'Основное меню' });
    expect(nav.className).toContain('dz-sidebar');
    expect(within(nav).getByRole('button', { name: /Компания и окружение: Acme, production/ })).toBeTruthy();
    expect(within(nav).getByRole('link', { name: /Инциденты/ }).getAttribute('aria-current')).toBe('page');
    expect(within(nav).getByText('Сейчас дежурит')).toBeTruthy();
    expect(screen.queryByRole('navigation', { name: 'Меню (узкая панель)' })).toBeNull();
    expect(screen.queryByRole('banner')).toBeNull();
  });

  it('exactly 1200px is still the sidebar, 1199px is the icon rail', async () => {
    const { viewport } = await app(1200);
    expect(screen.getByRole('navigation', { name: 'Основное меню' })).toBeTruthy();
    act(() => { viewport.set(1199); });
    expect(screen.queryByRole('navigation', { name: 'Основное меню' })).toBeNull();
    expect(screen.getByRole('navigation', { name: 'Меню (узкая панель)' })).toBeTruthy();
  });

  it('768-1199px: the icon rail of 44px buttons with a dot badge whose text is in the name', async () => {
    await app(834);
    const rail = screen.getByRole('navigation', { name: 'Меню (узкая панель)' });
    expect(rail.className).toContain('dz-rail');
    const link = within(rail).getByRole('link', { name: 'Инциденты, 1 новый' });
    expect(link.className).toContain('dz-rail-item');
    expect(link.getAttribute('aria-current')).toBe('page');
    expect(link.querySelector('.dz-rail-dot')).not.toBeNull();
    expect(screen.queryByRole('navigation', { name: 'Основное меню' })).toBeNull();
    expect(screen.queryByRole('banner')).toBeNull();
  });

  it('exactly 768px is the rail, 767px is the top bar', async () => {
    const { viewport } = await app(768);
    expect(screen.getByRole('navigation', { name: 'Меню (узкая панель)' })).toBeTruthy();
    act(() => { viewport.set(767); });
    expect(screen.queryByRole('navigation', { name: 'Меню (узкая панель)' })).toBeNull();
    expect(screen.getByRole('banner')).toBeTruthy();
  });

  it('< 768px: top bar with burger, page title and environment chip; no sidebar or rail', async () => {
    await app(390);
    const bar = screen.getByRole('banner');
    expect(bar.className).toContain('dz-topbar');
    expect(within(bar).getByRole('button', { name: 'Открыть меню' })).toBeTruthy();
    expect(bar.textContent).toContain('Инциденты');
    expect(bar.textContent).toContain('production');
    expect(screen.queryByRole('navigation')).toBeNull();
  });

  it('follows a resize live, in both directions, keeping the page', async () => {
    const { viewport } = await app(1440);
    act(() => { viewport.set(390); });
    expect(screen.getByRole('banner')).toBeTruthy();
    act(() => { viewport.set(1440); });
    expect(screen.getByRole('navigation', { name: 'Основное меню' })).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Инциденты');
  });

  it('the sidebar is 232px (kit) and the settings sidebar 220px; the rail is 68px', () => {
    const kit = readFileSync(join(process.cwd(), '../../packages/ui/src/shell/shell.css'), 'utf8');
    expect(kit).toMatch(/\.dz-sidebar \{[^}]*width: 232px/);
    expect(kit).toMatch(/\.dz-rail \{[^}]*width: 68px/);
    expect(kit).toMatch(/\.dz-topbar \{[^}]*min-height: 56px/);
    const css = readFileSync(join(process.cwd(), 'src/app/app.css'), 'utf8');
    expect(css).toMatch(/\.app-sidebar-settings \{ width: 220px/);
  });
});

describe('drawer under 768px', () => {
  it('opens from the burger as a labelled dialog of 300px with the switcher, the menu and the on-call block', async () => {
    await app(390);
    fireEvent.click(screen.getByRole('button', { name: 'Открыть меню' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.className).toContain('dz-drawer');
    expect(dialog.getAttribute('data-side')).toBe('left');
    expect(within(dialog).getByRole('link', { name: /Инциденты/ })).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: /Компания и окружение/ })).toBeTruthy();
    expect(within(dialog).getByText('Сейчас дежурит')).toBeTruthy();
    expect(readFileSync(join(process.cwd(), '../../packages/ui/src/drawer/drawer.css'), 'utf8')).toMatch(/min\(300px, 100%\)/);
  });

  it('Escape closes it and focus returns to the burger', async () => {
    await app(390);
    const burger = screen.getByRole('button', { name: 'Открыть меню' });
    burger.focus();
    fireEvent.click(burger);
    const dialog = await screen.findByRole('dialog');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    expect(document.activeElement).toBe(burger);
  });

  it('the close button closes it', async () => {
    await app(390);
    fireEvent.click(screen.getByRole('button', { name: 'Открыть меню' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Закрыть меню' }));
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
  });

  // CHANGED: the old test clicked the entry of the page that was already open, so it proved nothing about navigating
  it('choosing ANOTHER entry navigates to it and closes the drawer', async () => {
    const { app: booted } = await app(390, '/incidents');
    fireEvent.click(screen.getByRole('button', { name: 'Открыть меню' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('link', { name: 'Отчёты' }));
    await waitFor(() => { expect(booted.router.state.location.pathname).toBe('/reports'); });
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    await waitFor(() => { expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Отчёты'); });
  });

  it('is closed by itself when the window grows past the breakpoint', async () => {
    const { viewport } = await app(390);
    fireEvent.click(screen.getByRole('button', { name: 'Открыть меню' }));
    await screen.findByRole('dialog');
    act(() => { viewport.set(1440); });
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
  });
});

describe('company and environment switcher', () => {
  it('is a menu button: arrows open it, the current environment is marked, Enter switches, the label follows', async () => {
    await app(1440);
    const trigger = screen.getByRole('button', { name: /Компания и окружение: Acme, production/ });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const items = await screen.findAllByRole('menuitem');
    // the current environment and the current company are marked in text (a check mark alone is aria-hidden)
    expect(items.map((i) => i.textContent)).toEqual(['production (текущее)', 'staging', 'Acme (текущее)', 'Northwind Labs']);
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(items[0] as HTMLElement, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.click(items[1] as HTMLElement);
    await waitFor(() => { expect(screen.getByRole('button', { name: /Acme, staging/ })).toBeTruthy(); });
    expect(JSON.parse(localStorage.getItem('dozor.scope') ?? 'null')).toEqual({ companyId: '00000000-0000-4000-8000-0000000000a1', envId: '00000000-0000-4000-8000-0000000000b2' });
  });

  it('the name is the visible text with the purpose before it: no aria-label that hides it (axe label-content-name-mismatch, T-375 D8)', async () => {
    await app(1440);
    const trigger = screen.getByRole('button', { name: 'Компания и окружение: Acme, production' });
    expect(trigger.hasAttribute('aria-label')).toBe(false);
    expect(trigger.hasAttribute('aria-labelledby')).toBe(false);
    // what a sighted user reads, in order, is inside the name
    const visible = [...trigger.querySelectorAll('.app-switcher-text *')]
      .filter((el) => el.closest('.dz-sr-only') === null)
      .flatMap((el) => [...el.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent ?? ''))
      .filter((s) => s.trim() !== '');
    expect(visible).toEqual(['Acme', 'production']);
    expect('Компания и окружение: Acme, production').toContain(visible.join(', '));
  });

  it('Escape closes the menu and returns focus to the button', async () => {
    await app(1440);
    const trigger = screen.getByRole('button', { name: /Компания и окружение/ });
    fireEvent.click(trigger);
    const items = await screen.findAllByRole('menuitem');
    fireEvent.keyDown(items[0] as HTMLElement, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('switching the company re-applies the role: an owner of Acme is only a viewer in Northwind Labs', async () => {
    const { app: booted } = await app(834, '/settings/members');
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Team page');
    fireEvent.click(screen.getByRole('button', { name: /Профиль/ }));
    const northwind = (await screen.findAllByRole('menuitem')).find((i) => i.textContent === 'Northwind Labs');
    fireEvent.click(northwind as HTMLElement);
    // CHANGED (was: "Нет доступа" at the same page): the page of the old company is left, not re-guarded in place
    await waitFor(() => { expect(booted.router.state.location.pathname).toBe('/'); });
    expect(screen.queryByText('Team page')).toBeNull();
    // and the admin page of Acme is closed to this viewer of Northwind Labs
    await act(async () => { await booted.router.navigate({ to: '/settings/members' }); });
    expect(await screen.findByRole('heading', { name: 'Нет доступа' })).toBeTruthy();
  });

  it('shows the environment of the on-call block for the current environment and "nobody" when unknown', async () => {
    await renderApp({ width: 1440, fake: { onCall: null } });
    await screen.findByRole('heading', { level: 1 });
    await waitFor(() => { expect(screen.getByText('Дежурный не определён')).toBeTruthy(); });
  });

  it('on-call: the person and the end of the shift in the time zone of the profile', async () => {
    await app(1440);
    await waitFor(() => { expect(screen.getByText('Аня Ковалёва')).toBeTruthy(); });
    expect(screen.getByText(/^до /).textContent).toMatch(/^до .*10:00/);
  });
});

describe('compact layouts keep scope, theme and language in the profile menu', () => {
  it('rail: avatar button opens a menu with environments, companies, theme and language', async () => {
    await app(834);
    fireEvent.click(screen.getByRole('button', { name: /Профиль: Аня Ковалёва/ }));
    const labels = (await screen.findAllByRole('menuitem')).map((i) => i.textContent);
    expect(labels).toEqual(['production (текущее)', 'staging', 'Acme (текущее)', 'Northwind Labs', 'Документация', 'Светлая тема', 'English']);
  });
});

describe('settings group (G1-G4 of the mockups)', () => {
  it('on a settings page the sidebar is the settings menu, 220px, with the "Настройки" title and the current item marked', async () => {
    await app(1440, '/settings/members');
    const nav = screen.getByRole('navigation', { name: 'Настройки' });
    expect(nav.className).toContain('app-sidebar-settings');
    const current = within(nav).getByRole('link', { name: 'Участники и роли' });
    expect(current.getAttribute('aria-current')).toBe('page');
    expect(within(nav).queryByRole('link', { name: /Инциденты/ })).toBeNull();
    expect(within(nav).queryByRole('button', { name: /Компания и окружение/ })).toBeNull();
  });

  it('the settings entries are not offered to a role that may not open them', async () => {
    await app(1440, '/incidents', snapshotWithRole('engineer'));
    expect(screen.queryByRole('link', { name: 'Участники и роли' })).toBeNull();
  });
});

describe('theme and language controls', () => {
  it('the theme button switches data-theme and its own name; the choice is kept in localStorage', async () => {
    await app(1440);
    fireEvent.click(screen.getByRole('button', { name: 'Светлая тема' }));
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    expect(localStorage.getItem('dozor.theme')).toBe('light');
    expect(screen.getByRole('button', { name: 'Тёмная тема' })).toBeTruthy();
  });

  it('the language button switches the whole shell and the page title to English and back', async () => {
    await app(1440);
    expect(document.title).toBe('Инциденты · Dozor');
    expect(screen.getByRole('link', { name: 'Документация' }).getAttribute('href')).toBe('https://docs.dozor.run/');
    fireEvent.click(screen.getByRole('button', { name: 'English' }));
    expect(screen.getByRole('link', { name: 'Documentation' }).getAttribute('href')).toBe('https://docs.dozor.run/en/');
    expect(screen.getByRole('navigation', { name: 'Main menu' })).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Incidents');
    expect(screen.getByText('On call now')).toBeTruthy();
    await waitFor(() => { expect(document.title).toBe('Incidents · Dozor'); });
    expect(document.documentElement.lang).toBe('en');
    fireEvent.click(screen.getByRole('button', { name: 'Русский' }));
    expect(screen.getByRole('navigation', { name: 'Основное меню' })).toBeTruthy();
  });
});

describe('sticky bottom slot for incident actions (W4)', () => {
  it('under 768px the actions are portalled into the sticky bar at the bottom of the shell', async () => {
    await app(390);
    const group = screen.getByRole('group', { name: 'Действия с инцидентом' });
    expect(group.className).toContain('dz-bottom-actions');
    expect(group.closest('.app-bottom-slot')).not.toBeNull();
    expect(group.closest('main')).toBeNull();
    // landmark outside <main>: axe `region` rule
    expect(group.closest('aside')?.getAttribute('aria-label')).toBe('Действия');
    expect(screen.getByRole('complementary', { name: 'Действия' })).toBe(group.closest('.app-bottom-slot'));
    expect(within(group).getAllByRole('button').map((b) => b.textContent)).toEqual(['Статус', 'Счётчик 0']);
  });

  it('on wider screens they stay in the page', async () => {
    await app(1440);
    const group = screen.getByRole('group', { name: 'Действия с инцидентом' });
    // R2-6 (CHANGED back): above 768px they are in the page where the page renders them (the mockups put them in the header),
    // not in a slot at the end of the page column
    expect(group.closest('main')).not.toBeNull();
    expect(group.closest('.app-bottom-slot')).toBeNull();
    expect(group.className).not.toContain('dz-bottom-actions');
  });
});

describe('search palette (commands of the features)', () => {
  it('Ctrl+K opens it with focus in the field; commands and navigation match by label and keywords; Enter runs the first', async () => {
    const { app: booted } = await app(1440, '/settings/members');
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    const input = await screen.findByRole('combobox', { name: 'Что вы ищете' });
    expect(document.activeElement).toBe(input);
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toContain('Открыть инцидент');
    // the navigation entry to /incidents is replaced by the feature's own command for the same page, not listed twice
    fireEvent.change(input, { target: { value: 'авария' } });
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Открыть инцидент']);
    expect(screen.getByText('1 результат')).toBeTruthy();
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => { expect(booted.router.state.location.pathname).toBe('/incidents'); });
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
  });

  it('arrow keys move the active option (aria-activedescendant) and wrap; nothing found is announced', async () => {
    await app(1440);
    fireEvent.keyDown(document, { key: 'K', metaKey: true });
    const input = await screen.findByRole('combobox');
    const options = screen.getAllByRole('option');
    expect(input.getAttribute('aria-activedescendant')).toBe(options[0]?.id);
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(input.getAttribute('aria-activedescendant')).toBe(options[options.length - 1]?.id);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.getAttribute('aria-activedescendant')).toBe(options[0]?.id);
    fireEvent.change(input, { target: { value: 'zzzz' } });
    expect(screen.getByText('Ничего не найдено')).toBeTruthy();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByRole('combobox')).toBeTruthy();
  });

  it('Escape closes it', async () => {
    await app(1440);
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    const dialog = await screen.findByRole('dialog');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
  });

  it('a role never sees commands or pages it may not open', async () => {
    await app(1440, '/incidents', snapshotWithRole('engineer'));
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    await screen.findByRole('combobox');
    expect(screen.getAllByRole('option').map((o) => o.textContent)).not.toContain('Участники и роли');
  });

  it('keeps group heading ids and option ids separate even when a row key is literally g0', async () => {
    installViewport(1440);
    const booted = await createApp({
      loaders: fixtureLoaders,
      strict: true,
      apiBase: '/api/v1',
      csrf: { strategy: 'none' },
      timeZonePolicy: 'profile-first',
      companiesPath: '/me/orgs',
      bootstrap: createFakeBootstrap({ snapshot: owner }),
      wsUrl: null,
      createChannel: undefined,
      history: createMemoryHistory({ initialEntries: ['/incidents'] }),
    });
    const runG0 = vi.fn();
    function G0SearchProvider({ query, onReport }: PaletteSearchProps) {
      useEffect(() => {
        onReport({
          items: [{ id: 'svc-1', group: 'Сервисы', label: 'svc-1', hint: null, run: () => undefined }],
          settled: true,
          answers: query.trim(),
          failed: false,
        });
      }, [query, onReport]);
      return null;
    }
    const registryWithG0 = {
      ...booted.registry,
      commands: [
        { id: 'g0', featureId: 'incidents', label: appMessages.ref('paletteCommands'), action: { kind: 'run' as const, run: runG0 }, minRole: 'viewer' as const },
      ],
      paletteSearch: [
        {
          featureId: 'incidents',
          load: () => Promise.resolve({ default: G0SearchProvider }),
        },
      ],
    };
    render(
      <App
        services={{ ...booted.services, registry: registryWithG0 }}
        queryClient={booted.queryClient}
        router={booted.router}
        realtime={null}
        timeZonePolicy="profile-first"
        strictI18n
      />,
    );
    await screen.findByRole('heading', { level: 1 });
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    const input = await screen.findByRole<HTMLInputElement>('combobox', { name: 'Что вы ищете' });
    // Typing triggers the entity search so group g0 gets a visible heading, and matches command id='g0' in group g1
    fireEvent.change(input, { target: { value: 'Команды' } });
    const group = await screen.findByRole('group', { name: 'Сервисы' });
    const headingId = group.getAttribute('aria-labelledby');
    expect(headingId).toBeTruthy();
    const headingEl = headingId === null ? null : document.getElementById(headingId);
    expect(headingEl?.textContent).toBe('Сервисы');

    const commandOption = screen.getByRole('option', { name: 'Команды' });
    expect(commandOption.id).not.toBe(headingId);
    expect(headingId).toMatch(/-h-g0$/);
    expect(commandOption.id).toMatch(/-o-g0$/);

    // Move active highlight to the g0 option and confirm aria-activedescendant points at the option, not the heading
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.getAttribute('aria-activedescendant')).toBe(commandOption.id);
    expect(document.getElementById(commandOption.id)).toBe(commandOption);
    expect(document.querySelectorAll(`[id="${headingId}"]`)).toHaveLength(1);
    expect(document.querySelectorAll(`[id="${commandOption.id}"]`)).toHaveLength(1);
  });
});

describe('landmarks, skip link, focus and titles', () => {
  it('has one main landmark, a skip link first in the tab order that moves focus to main, and named navigations', async () => {
    await app(1440);
    expect(screen.getAllByRole('main')).toHaveLength(1);
    const skip = screen.getByRole('link', { name: 'Перейти к содержимому' });
    expect(skip.getAttribute('href')).toBe('#main');
    expect(document.body.querySelector('a, button')).toBe(skip);
    fireEvent.click(skip);
    expect(document.activeElement).toBe(screen.getByRole('main'));
  });

  it('after a navigation focus moves to main, the title follows the page, and it is announced in a polite live region', async () => {
    const { app: booted } = await app(1440, '/settings/members');
    expect(document.title).toBe('Участники и роли · Dozor');
    await act(async () => { await booted.router.navigate({ to: '/incidents' }); });
    await waitFor(() => { expect(document.activeElement).toBe(screen.getByRole('main')); });
    expect(document.title).toBe('Инциденты · Dozor');
    const live = screen.getAllByRole('status').find((s) => s.getAttribute('aria-live') === 'polite');
    expect(live?.textContent).toBe('Инциденты');
  });

  it('does not steal focus on the first load', async () => {
    await app(1440);
    expect(document.activeElement).toBe(document.body);
  });

  it('exactly one element has aria-current=page in the sidebar', async () => {
    await app(1440);
    const nav = screen.getByRole('navigation', { name: 'Основное меню' });
    expect(nav.querySelectorAll('[aria-current="page"]')).toHaveLength(1);
  });

  it('a menu entry is a real link (open in a new tab works) and a plain click navigates without a reload', async () => {
    const { app: booted } = await app(1440);
    const link = within(screen.getByRole('navigation', { name: 'Основное меню' })).getByRole('link', { name: /Инциденты/ });
    expect(link.getAttribute('href')).toBe('/incidents');
    const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    link.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    const modified = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ctrlKey: true });
    link.dispatchEvent(modified);
    expect(modified.defaultPrevented).toBe(false);
    expect(booted.router.state.location.pathname).toBe('/incidents');
  });

  it('no motion of its own: reduced motion is global in the kit and app.css adds no animation', () => {
    const css = readFileSync(join(process.cwd(), 'src/app/app.css'), 'utf8');
    expect(css).not.toMatch(/animation|transition|@keyframes/);
    expect(readFileSync(join(process.cwd(), '../../packages/ui/src/tokens/base.css'), 'utf8')).toContain('prefers-reduced-motion');
  });
});

describe('role guards (deny by default)', () => {
  it('a viewer opening an admin page sees "no access" inside the shell, and the page code is not shown', async () => {
    await renderApp({ width: 1440, path: '/settings/members', fake: { snapshot: snapshotWithRole('viewer') } });
    expect(await screen.findByRole('heading', { name: 'Нет доступа' })).toBeTruthy();
    expect(screen.queryByText('Team page')).toBeNull();
    expect(screen.getByRole('navigation', { name: 'Основное меню' })).toBeTruthy();
  });

  it('every role below admin is denied, admin and owner are let in', async () => {
    for (const role of ['viewer', 'engineer']) {
      const { unmount } = await renderApp({ width: 1440, path: '/settings/members', fake: { snapshot: snapshotWithRole(role) } });
      expect(await screen.findByRole('heading', { name: 'Нет доступа' }), role).toBeTruthy();
      unmount();
      cleanup();
    }
    for (const role of ['admin', 'owner']) {
      const { unmount } = await renderApp({ width: 1440, path: '/settings/members', fake: { snapshot: snapshotWithRole(role) } });
      expect(await screen.findByText('Team page'), role).toBeTruthy();
      unmount();
      cleanup();
    }
  });

  it('a role the client does not know is denied everywhere that asks for a role', async () => {
    await renderApp({ width: 1440, path: '/incidents', fake: { snapshot: snapshotWithRole('auditor') } });
    expect(await screen.findByRole('heading', { name: 'Нет доступа' })).toBeTruthy();
  });

  it('without a session a protected page sends the user to the sign-in route with a safe return address', async () => {
    const { app: booted } = await renderApp({ width: 1440, path: '/incidents?tab=open', fake: { signedOut: true } });
    expect((await screen.findByRole('heading', { level: 1 })).textContent).toBe('Вход');
    await waitFor(() => { expect(booted.router.state.location.pathname).toBe('/login'); });
    expect(new URLSearchParams(booted.router.state.location.searchStr).get('next')).toBe('/incidents?tab=open');
    expect(screen.queryByRole('navigation')).toBeNull();
  });

  it('without a session and without a sign-in route the built-in "sign in required" screen is shown (no loop)', async () => {
    const loaders = Object.fromEntries(Object.entries(fixtureLoaders).filter(([path]) => !path.includes('/login/')));
    await renderApp({ width: 1440, path: '/incidents', fake: { signedOut: true }, boot: { loaders } });
    expect(await screen.findByRole('heading', { level: 1, name: 'Войдите ещё раз' })).toBeTruthy();
    expect(screen.queryByRole('navigation')).toBeNull();
  });

  it('a bootstrap failure shows a retry instead of a blank page, and retrying loads the session', async () => {
    let failing = true;
    const { createFakeBootstrap } = await import('../session/fake');
    const inner = createFakeBootstrap({ snapshot: owner });
    const bootstrap = {
      load: (signal: AbortSignal) => (failing ? Promise.reject(new Error('down')) : inner.load(signal)),
      loadOnCall: (...args: Parameters<typeof inner.loadOnCall>) => inner.loadOnCall(...args),
    };
    const reported: unknown[] = [];
    const previous = setErrorSink((e) => reported.push(e));
    await renderApp({ width: 1440, path: '/incidents', boot: { bootstrap } });
    expect(await screen.findByRole('heading', { name: 'Что-то сломалось у нас' })).toBeTruthy();
    failing = false;
    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
    await waitFor(() => { expect(screen.queryByRole('heading', { name: 'Что-то сломалось у нас' })).toBeNull(); });
    setErrorSink(previous);
  });

  it('a user without a company reaches signed-in pages only; role pages are denied', async () => {
    await renderApp({ width: 1440, path: '/incidents', fake: { snapshot: { user: owner.user, companies: [] } } });
    // not "no access, ask for another role": the account has to create or join a company
    expect(await screen.findByText('У вас пока нет компании')).toBeTruthy();
    expect(screen.queryByText('Нет доступа')).toBeNull();
  });

  it('a 401 anywhere signs the user out once: the cache is cleared and the user lands on the sign-in page', async () => {
    const { app: booted } = await app(1440);
    booted.queryClient.setQueryData(['dozor', 'x'], { secret: 1 });
    act(() => { booted.services.session.markSignedOut(); });
    await waitFor(() => { expect(booted.router.state.location.pathname).toBe('/login'); });
    expect(booted.queryClient.getQueryData(['dozor', 'x'])).toBeUndefined();
  });
});

describe('X8 boundaries', () => {
  it('an unknown address is the not-found screen inside the shell, with a way back', async () => {
    await renderApp({ width: 1440, path: '/nowhere', fake: { snapshot: owner } });
    expect(await screen.findByRole('heading', { name: 'Такой страницы нет' })).toBeTruthy();
    expect(screen.getByRole('navigation', { name: 'Основное меню' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'На главную' })).toBeTruthy();
    await waitFor(() => { expect(document.title).toBe('Страница не найдена · Dozor'); });
  });

  it('a screen that throws shows the error boundary inside the shell, is reported, and does not take the app down', async () => {
    const reported: unknown[] = [];
    const previous = setErrorSink((e) => reported.push(e));
    const originalError = console.error;
    console.error = () => undefined;
    try {
      const { app: booted } = await renderApp({ width: 1440, path: '/incidents/boom', fake: { snapshot: owner } });
      expect(await screen.findByRole('heading', { name: 'Что-то сломалось у нас' })).toBeTruthy();
      expect(screen.getByRole('navigation', { name: 'Основное меню' })).toBeTruthy();
      expect(reported.some((e) => e instanceof Error && e.message === 'boom')).toBe(true);
      await act(async () => { await booted.router.navigate({ to: '/incidents' }); });
      expect((await screen.findByRole('heading', { level: 1 })).textContent).toBe('Инциденты');
    } finally {
      console.error = originalError;
      setErrorSink(previous);
    }
  });

  it('a feature that failed to load in production is left out, the rest works, and a quiet notice says so', async () => {
    const reported: unknown[] = [];
    const previous = setErrorSink((e) => reported.push(e));
    const loaders = { ...fixtureLoaders, '../features/broken/feature.ts': () => Promise.reject(new Error('chunk 404')) };
    await renderApp({ width: 1440, path: '/incidents', fake: { snapshot: owner }, boot: { loaders, strict: false } });
    expect((await screen.findByRole('heading', { level: 1 })).textContent).toBe('Инциденты');
    expect(screen.getByText('1 раздел не загрузился')).toBeTruthy();
    // the chunk error, and the badge of the flaky fixture feature that throws (isolated, reported)
    expect(reported.some((e) => e instanceof Error && e.message === 'chunk 404')).toBe(true);
    setErrorSink(previous);
  });

  it('in development the same broken feature fails loudly at start', async () => {
    const loaders = { ...fixtureLoaders, '../features/broken/feature.ts': () => Promise.reject(new Error('chunk 404')) };
    await expect(renderApp({ boot: { loaders, strict: true } })).rejects.toThrow(/broken web features/);
  });
});
