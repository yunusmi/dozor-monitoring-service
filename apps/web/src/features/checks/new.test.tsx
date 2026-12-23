// T-390: G1 "Новая проверка" and the A1 button "Проверка" open /checks/new: the service first, then the same K1 form a service opens.
import { MutationObserver } from '@tanstack/react-query';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ApiError } from '../../app/public';
import { DEMO_ENV_PROD_ID, DEMO_ENV_STAGING_ID } from '../../app/session/fake';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { probeLoaders, renderProbe, type RoleOptions } from '../search/probe.test-utils';
import { ALL_CHECKS_PATH, OVERVIEW_PATH } from './CheckFormPage';
import { AllChecksView } from './ChecksPage';
import { createFakeCheckFormSource, createFakeServicePickSource, pickOf, type FakeServicePick } from './fake';
import { createFakeAllChecksSource, sampleListedChecks } from './fakeList';
import type { ServiceInfo } from './contract';
import { NewCheckView } from './NewCheckPage';
import { pickable, type PickableService } from './pick';

const OWNER: RoleOptions = { role: 'owner', unrestrictedScope: true };
const LIMITED: RoleOptions = { role: 'engineer', unrestrictedScope: false };
const CLOCK = (): number => Date.UTC(2026, 11, 4, 12);
const OTHER_ENV = '00000000-0000-4000-8000-0000000000e9';

const service = (n: number, name: string, envIds: readonly string[], host: string): ServiceInfo => ({
  id: `00000000-0000-4000-8000-00000000a0${String(n).padStart(2, '0')}`,
  name,
  managedBy: null,
  envs: envIds.map((envId) => ({ envId, baseUrl: `https://${host}`, enabled: true })),
});
const GATEWAY = service(1, 'gateway', [DEMO_ENV_PROD_ID, DEMO_ENV_STAGING_ID], 'gateway.example.com');
const AUTH = service(2, 'auth', [DEMO_ENV_PROD_ID], 'auth.example.com');
// lives partly outside the scope of a limited member
const BILLING = service(3, 'billing', [DEMO_ENV_PROD_ID, OTHER_ENV], 'billing.example.com');
const ALL = [GATEWAY, AUTH, BILLING];

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  expect(takeUnexpectedErrors()).toEqual([]);
});

interface MountOptions {
  readonly role?: RoleOptions;
  readonly list?: readonly PickableService[];
  readonly backTo?: string;
  readonly pick?: FakeServicePick;
}

async function mount({ role = OWNER, list = ALL.map(pickOf), backTo = ALL_CHECKS_PATH, pick }: MountOptions = {}) {
  const form = createFakeCheckFormSource({ services: ALL });
  const services = pick ?? createFakeServicePickSource(list);
  const app = await renderProbe(<NewCheckView source={form} services={services} backTo={backTo} now={CLOCK} />, role);
  return { form, services, app };
}

const picker = () => screen.findByRole<HTMLSelectElement>('combobox', { name: 'Сервис' });
const choose = async (name: string): Promise<void> => {
  const select = await picker();
  const option = within(select).getByRole<HTMLOptionElement>('option', { name });
  fireEvent.change(select, { target: { value: option.value } });
};
const pathField = () => screen.findByLabelText<HTMLInputElement>('Путь от базового URL');
const saveButton = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Сохранить проверку' });
async function testAndSave(): Promise<void> {
  fireEvent.click(screen.getByRole('button', { name: 'Проверить' }));
  await screen.findByText('Проверка прошла');
  await waitFor(() => { expect(saveButton().disabled).toBe(false); });
  fireEvent.click(saveButton());
}

describe('G1: the button "Новая проверка"', () => {
  it('an engineer gets it, leading to /checks/new from G1', async () => {
    await renderProbe(<AllChecksView source={createFakeAllChecksSource({ checks: sampleListedChecks() })} />, { role: 'engineer', unrestrictedScope: true });
    const link = await screen.findByRole('link', { name: 'Новая проверка' });
    expect(link.getAttribute('href')).toBe('/checks/new?from=all');
    expect(link.className).toContain('dz-btn-primary');
  });

  it('a viewer does not', async () => {
    await renderProbe(<AllChecksView source={createFakeAllChecksSource({ checks: sampleListedChecks() })} />, { role: 'viewer', unrestrictedScope: true });
    expect(await screen.findByRole('heading', { level: 1, name: 'Проверки' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Новая проверка' })).toBeNull();
  });
});

describe('/checks/new: the service picker', () => {
  it('asks for the service first: the services by name, no form before the choice', async () => {
    const { services } = await mount();
    expect(await screen.findByRole('heading', { level: 1, name: 'Новая проверка' })).toBeTruthy();
    const select = await picker();
    expect(within(select).getAllByRole<HTMLOptionElement>('option').map((o) => o.textContent)).toEqual(['Выберите сервис', 'auth', 'billing', 'gateway']);
    expect(select.value).toBe('');
    expect(screen.getByText('Проверка принадлежит сервису. Смена сервиса начинает форму заново.')).toBeTruthy();
    expect(screen.getByText('Выберите сервис, чтобы настроить проверку.')).toBeTruthy();
    expect(screen.queryByLabelText('Путь от базового URL')).toBeNull();
    expect(screen.queryByRole('group', { name: 'Тип проверки' })).toBeNull();
    expect(services.reads()).toBe(1);
  });

  it('shows the form of the chosen service, embedded: one heading and one crumb, the frame\'s', async () => {
    await mount();
    await choose('gateway');
    expect((await pathField()).value).toBe('/');
    expect(screen.getByText('GET https://gateway.example.com/')).toBeTruthy();
    expect(screen.queryByText('Выберите сервис, чтобы настроить проверку.')).toBeNull();
    // the probe page has its own h1; the frame adds one, the embedded form none
    expect(screen.getAllByRole('heading', { level: 1, name: 'Новая проверка' })).toHaveLength(1);
    expect(screen.queryByText('Сервис gateway')).toBeNull();
    expect(screen.getAllByRole('link', { name: 'Ко всем проверкам' })).toHaveLength(1);
  });

  it('saves to the chosen service after a passed test and goes back to G1', async () => {
    const { form, app } = await mount();
    await choose('auth');
    fireEvent.change(await pathField(), { target: { value: '/health' } });
    await testAndSave();
    await waitFor(() => { expect(app.app.router.state.location.pathname).toBe(ALL_CHECKS_PATH); });
    expect(form.calls.creates).toHaveLength(1);
    expect(form.calls.creates[0]?.serviceId).toBe(AUTH.id);
    expect(form.calls.creates[0]?.body).toMatchObject({ kind: 'http', config: { method: 'GET', path: '/health' } });
    // the test ran against the chosen service too
    expect(form.calls.tests[0]).toMatchObject({ service_id: AUTH.id });
  });

  it.each([['succeeds', false], ['fails', true]] as const)('T-390: the picker is disabled while the embedded form saves (the save %s)', async (_, fails) => {
    const form = createFakeCheckFormSource({ services: ALL });
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const slow: typeof form = {
      ...form,
      create: async (...args) => {
        await held;
        if (fails) throw new ApiError({ code: 'validation_failed', status: 400, message: 'no' });
        return form.create(...args);
      },
    };
    const app = await renderProbe(<NewCheckView source={slow} services={createFakeServicePickSource(ALL.map(pickOf))} backTo={ALL_CHECKS_PATH} now={CLOCK} />, OWNER);
    await choose('auth');
    fireEvent.change(await pathField(), { target: { value: '/health' } });
    const select = await picker();
    expect(select.disabled).toBe(false);
    await testAndSave();
    await waitFor(() => { expect(select.disabled).toBe(true); });
    release();
    if (fails) {
      // refused: the form stays with its message, and another service may be chosen again
      await waitFor(() => { expect(select.disabled).toBe(false); });
      expect(app.app.router.state.location.pathname).not.toBe(ALL_CHECKS_PATH);
    } else {
      await waitFor(() => { expect(app.app.router.state.location.pathname).toBe(ALL_CHECKS_PATH); });
      expect(form.calls.creates).toHaveLength(1);
    }
  });

  it('T-455: after an unknown outcome the picker and the save are usable while the lists are read again', async () => {
    let creates = 0;
    let reads = 0;
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const form = createFakeCheckFormSource({ services: ALL, fail: (c) => (c === 'create' && ++creates === 1 ? new ApiError({ code: 'unknown_code', status: 503, message: 'down' }) : null) });
    // the first read shows the form; the re-read after the unknown outcome hangs until released
    const slow: typeof form = { ...form, service: async (...args) => { if (++reads > 1) await held; return form.service(...args); } };
    await renderProbe(<NewCheckView source={slow} services={createFakeServicePickSource(ALL.map(pickOf))} backTo={ALL_CHECKS_PATH} now={CLOCK} />, OWNER);
    await choose('auth');
    fireEvent.change(await pathField(), { target: { value: '/health' } });
    const select = await picker();
    await testAndSave();
    expect(await screen.findByText(/Возможно, она уже сохранена/)).toBeTruthy();
    await waitFor(() => { expect(reads).toBe(2); });
    await waitFor(() => { expect(select.disabled).toBe(false); });
    expect(saveButton().disabled).toBe(false);
    release();
  });

  it('T-454: a save elsewhere in the app (not the form\'s) leaves the picker usable', async () => {
    const { app } = await mount();
    await choose('auth');
    const select = await picker();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const other = new MutationObserver(app.app.queryClient, { mutationKey: ['other', 'save'], mutationFn: () => held });
    const running = other.mutate();
    await waitFor(() => { expect(app.app.queryClient.isMutating()).toBe(1); });
    expect(select.disabled).toBe(false);
    release();
    await running;
  });

  it('from the overview, Cancel and the crumb lead back to the overview', async () => {
    const { app } = await mount({ backTo: OVERVIEW_PATH });
    const crumb = await screen.findByRole('link', { name: 'К обзору' });
    expect(crumb.getAttribute('href')).toBe('/');
    await choose('gateway');
    await pathField();
    fireEvent.click(screen.getByRole('button', { name: 'Отмена' }));
    await waitFor(() => { expect(app.app.router.state.location.pathname).toBe('/'); });
  });

  it('another service starts the form again: no draft and no passed test carry over, and the save goes to the new one', async () => {
    const { form } = await mount();
    await choose('gateway');
    fireEvent.change(await pathField(), { target: { value: '/push-api/health' } });
    fireEvent.click(screen.getByRole('button', { name: 'Проверить' }));
    await screen.findByText('Проверка прошла');
    await waitFor(() => { expect(saveButton().disabled).toBe(false); });

    await choose('auth');
    await waitFor(() => { expect(screen.getByText('GET https://auth.example.com/')).toBeTruthy(); });
    expect((await pathField()).value).toBe('/');
    expect(saveButton().disabled).toBe(true);
    expect(screen.queryByText('Проверка прошла')).toBeNull();

    fireEvent.change(await pathField(), { target: { value: '/login' } });
    await testAndSave();
    await waitFor(() => { expect(form.calls.creates).toHaveLength(1); });
    expect(form.calls.creates[0]?.serviceId).toBe(AUTH.id);
  });

  it('a limited engineer is offered only the services whose environments are all theirs', async () => {
    await mount({ role: LIMITED });
    const select = await picker();
    expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual(['Выберите сервис', 'auth', 'gateway']);
  });

  it('a limited engineer with no such service is told why, with no picker', async () => {
    await mount({ role: LIMITED, list: [pickOf(BILLING)] });
    expect(await screen.findByText(/Нет сервисов, которые вы можете менять/)).toBeTruthy();
    expect(screen.queryByRole('combobox', { name: 'Сервис' })).toBeNull();
  });
});

describe('/checks/new: loading, empty, error and rights', () => {
  it('a quiet loading line first', async () => {
    await mount({ pick: createFakeServicePickSource(ALL.map(pickOf), { delayMs: 60 }) });
    expect((await screen.findByText('Загружаем сервисы…')).getAttribute('role')).toBe('status');
    expect(await picker()).toBeTruthy();
    expect(screen.queryByText('Загружаем сервисы…')).toBeNull();
  });

  it('no services at all: a check needs one, and the way to add it', async () => {
    await mount({ list: [] });
    expect(await screen.findByRole('heading', { level: 2, name: 'Сервисов пока нет' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Добавить сервис' }).getAttribute('href')).toBe('/services/new');
    expect(screen.queryByRole('combobox', { name: 'Сервис' })).toBeNull();
  });

  it('a failed read offers a retry that works', async () => {
    let fails = 2;
    await mount({ pick: createFakeServicePickSource(ALL.map(pickOf), { fail: () => (fails-- > 0 ? new ApiError({ code: 'unknown_code', status: 500, message: 'x' }) : null) }) });
    fireEvent.click(await screen.findByRole('button', { name: 'Повторить' }, { timeout: 5000 }));
    expect(await picker()).toBeTruthy();
  });

  it('a refused read is the forbidden screen', async () => {
    await mount({ pick: createFakeServicePickSource([], { fail: () => new ApiError({ code: 'forbidden', status: 403, message: 'x' }) }) });
    expect(await screen.findByRole('heading', { name: 'Нет доступа' })).toBeTruthy();
    expect(screen.queryByRole('combobox', { name: 'Сервис' })).toBeNull();
  });

  it('a viewer gets the forbidden screen and the list is not read', async () => {
    const { services } = await mount({ role: { role: 'viewer', unrestrictedScope: true } });
    expect(await screen.findByRole('heading', { name: 'Нет доступа' })).toBeTruthy();
    expect(screen.queryByRole('combobox', { name: 'Сервис' })).toBeNull();
    expect(services.reads()).toBe(0);
  });
});

describe('the route /checks/new (the A1 button links there)', () => {
  const loaders = { ...probeLoaders, '/src/features/checks/feature.ts': () => import('./feature') };
  const json = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200 });
  const AT = '2026-11-01T10:00:00.000Z';
  const row = { id: GATEWAY.id, name: 'gateway', type: 'http', owner_team: null, managed_by: null, envs: [{ env_id: DEMO_ENV_PROD_ID, base_url: 'https://gateway.example.com', enabled: true }], deps: [], created_at: AT };
  const urlOf = (url: string | URL | Request): string => (typeof url === 'string' ? url : url instanceof URL ? url.href : url.url);
  const seen: string[] = [];
  const fetchFake = (url: string | URL | Request): Promise<Response> => {
    const path = new URL(urlOf(url), 'http://x').pathname;
    seen.push(path);
    if (path.endsWith('/services')) return Promise.resolve(json({ items: [row], next_cursor: null }));
    return Promise.resolve(new Response(JSON.stringify({ error: { code: 'not_found', message: 'x' } }), { status: 404 }));
  };

  it('opens the screen for an engineer (no 404), reading the services', async () => {
    seen.length = 0;
    await renderProbe(null, { role: 'engineer', unrestrictedScope: true }, { path: '/checks/new', boot: { loaders, fetch: fetchFake } });
    expect(await screen.findByRole('heading', { level: 1, name: 'Новая проверка' })).toBeTruthy();
    const select = await picker();
    expect(within(select).getByRole('option', { name: 'gateway' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'К обзору' }).getAttribute('href')).toBe('/');
    expect(seen.some((p) => p.endsWith('/services'))).toBe(true);
  });

  it('?from=all goes back to G1', async () => {
    await renderProbe(null, { role: 'engineer', unrestrictedScope: true }, { path: '/checks/new?from=all', boot: { loaders, fetch: fetchFake } });
    expect((await screen.findByRole('link', { name: 'Ко всем проверкам' })).getAttribute('href')).toBe(ALL_CHECKS_PATH);
  });

  it('is closed to a viewer', async () => {
    await renderProbe(null, { role: 'viewer', unrestrictedScope: true }, { path: '/checks/new', boot: { loaders, fetch: fetchFake } });
    expect(await screen.findByRole('heading', { name: 'Нет доступа' })).toBeTruthy();
    expect(screen.queryByRole('combobox', { name: 'Сервис' })).toBeNull();
  });
});

describe('pickable', () => {
  const member = (unrestrictedScope: boolean, role = 'engineer') => ({ role, unrestrictedScope, environments: [{ id: DEMO_ENV_PROD_ID }, { id: DEMO_ENV_STAGING_ID }] });
  const p = (id: string, name: string, envIds: readonly string[]): PickableService => ({ id, name, envIds });

  it('sorts by name, then id', () => {
    expect(pickable(member(true), [p('b', 'x', []), p('a', 'x', []), p('c', 'a', [])]).map((s) => s.id)).toEqual(['c', 'a', 'b']);
  });

  it('a limited member: only services that live somewhere and only in their environments', () => {
    const list = [p('1', 'in', [DEMO_ENV_PROD_ID]), p('2', 'half', [DEMO_ENV_PROD_ID, OTHER_ENV]), p('3', 'nowhere', []), p('4', 'both', [DEMO_ENV_PROD_ID, DEMO_ENV_STAGING_ID])];
    expect(pickable(member(false), list).map((s) => s.id)).toEqual(['4', '1']);
    expect(pickable(member(true), list).map((s) => s.id)).toEqual(['4', '2', '1', '3']);
  });

  it('below an engineer, or without a member, nothing is offered', () => {
    expect(pickable(member(true, 'viewer'), [p('1', 'a', [DEMO_ENV_PROD_ID])])).toEqual([]);
    expect(pickable(null, [p('1', 'a', [DEMO_ENV_PROD_ID])])).toEqual([]);
  });
});
