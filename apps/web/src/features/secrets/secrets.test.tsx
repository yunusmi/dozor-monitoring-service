import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QueryClient } from '@tanstack/react-query';
import { ApiError } from '../../app/public';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { probeLoaders, renderProbe, type RoleOptions } from '../search/probe.test-utils';
import { createFakeSecretsSource, SAMPLE_SECRETS } from './fake';
import { SecretsView } from './SecretsPage';
import { createHttpSecretsSource, parseSecret, parseSecretList, type SecretRow, type SecretsSource } from './source';

const VALUE = 'Zq9-never-show-me-7731';
const NEW_VALUE = 'Rt4-rotated-secret-5520';
const OWNER: RoleOptions = { role: 'owner', unrestrictedScope: true };

const logged: string[] = [];
beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  document.documentElement.removeAttribute('data-theme');
  logged.length = 0;
  for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, m).mockImplementation((...args: unknown[]) => { logged.push(args.map((a) => (a instanceof Error ? `${a.message} ${String(a.stack)}` : JSON.stringify(a) ?? String(a))).join(' ')); });
  }
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  expect(takeUnexpectedErrors()).toEqual([]);
});

const loaders = { ...probeLoaders, '/src/features/secrets/feature.ts': () => import('./feature') };

async function mount(source: SecretsSource = createFakeSecretsSource(SAMPLE_SECRETS), role: RoleOptions = OWNER) {
  return renderProbe(<SecretsView source={source} />, role);
}

/** Everything the app keeps that a value could leak into. */
function stores(client: QueryClient): string {
  const queries = client.getQueryCache().getAll().map((q) => JSON.stringify({ key: q.queryKey, data: q.state.data, error: q.state.error instanceof Error ? q.state.error.message : q.state.error }));
  const mutations = client.getMutationCache().getAll().map((m) => JSON.stringify({ key: m.options.mutationKey, vars: m.state.variables, data: m.state.data }));
  const storage = [JSON.stringify({ ...localStorage }), JSON.stringify({ ...sessionStorage })];
  return [...queries, ...mutations, ...storage, window.location.href, document.title, ...logged].join('\n');
}

function expectNoValue(app: Awaited<ReturnType<typeof mount>>, ...values: string[]): void {
  const dom = `${document.body.innerHTML}\n${document.body.textContent}`;
  const everything = `${dom}\n${stores(app.app.queryClient)}\n${app.app.router.state.location.href}`;
  for (const v of values) expect(everything).not.toContain(v);
  // typed text is in no input either (a form field keeps it as a property, not in innerHTML)
  for (const el of document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea')) for (const v of values) expect(el.value).not.toContain(v);
}

const notice = (): string => document.querySelector('.secrets-notice')?.textContent ?? '';
const dialogOf = (name: RegExp | string) => screen.findByRole('dialog', { name });

async function openCreate(): Promise<HTMLElement> {
  fireEvent.click(await screen.findByRole('button', { name: 'Секрет' }));
  return dialogOf('Новый секрет');
}

describe('a value is never shown after saving', () => {
  it('create: the value is gone from the DOM, the cache, the URL, storage and logs, and it reached the server', async () => {
    const source = createFakeSecretsSource(SAMPLE_SECRETS);
    const app = await mount(source);
    const dialog = await openCreate();
    fireEvent.change(within(dialog).getByLabelText(/^Имя/), { target: { value: 'new-token' } });
    fireEvent.change(within(dialog).getByLabelText('Тип'), { target: { value: 'token' } });
    const field = within(dialog).getByLabelText(/^Значение/);
    fireEvent.change(field, { target: { value: VALUE } });
    expect((field as HTMLInputElement).value).toBe(VALUE);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));

    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    expect((await screen.findAllByText('new-token')).length).toBeGreaterThan(0);
    expect(notice()).toContain('Секрет «new-token» сохранён.');
    expect(source.sentValueFor('sec-1', null)).toBe(VALUE);
    expectNoValue(app, VALUE);
    // and not in the list refetched after the save either
    await waitFor(() => { expect(source.calls.filter((c) => c === 'list').length).toBeGreaterThanOrEqual(2); });
    expectNoValue(app, VALUE);
  });

  it('the field is emptied the moment the submit is accepted, even when the save then fails', async () => {
    let release: () => void = () => undefined;
    const base = createFakeSecretsSource(SAMPLE_SECRETS);
    const slow: SecretsSource = { ...base, create: async () => { await new Promise<void>((r) => { release = r; }); throw new Error(`boom ${VALUE}`); } };
    const app = await mount(slow);
    const dialog = await openCreate();
    fireEvent.change(within(dialog).getByLabelText(/^Имя/), { target: { value: 'x' } });
    const field = within(dialog).getByLabelText<HTMLInputElement>(/^Значение/);
    fireEvent.change(field, { target: { value: VALUE } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => { expect(field.value).toBe(''); });
    release();
    const alert = await within(dialog).findByRole('alert');
    // the error text is ours: an error that carries the value (an echoing server) is never printed
    expect(alert.textContent).toContain('Значение не сохранено');
    expectNoValue(app, VALUE);
    expect(field.value).toBe('');
  });

  it('a server error that echoes the value (message and body) stays out of the screen', async () => {
    const base = createFakeSecretsSource(SAMPLE_SECRETS);
    const echo: SecretsSource = { ...base, create: () => Promise.reject(new ApiError({ code: 'validation_failed', status: 422, message: `bad value ${VALUE}`, field: VALUE })) };
    const app = await mount(echo);
    const dialog = await openCreate();
    fireEvent.change(within(dialog).getByLabelText(/^Имя/), { target: { value: 'x' } });
    fireEvent.change(within(dialog).getByLabelText(/^Значение/), { target: { value: VALUE } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain('Сервер не принял данные');
    expectNoValue(app, VALUE);
  });

  it('rotate: neither the old nor the new value is on the screen, in the cache or in the logs; the dialog shows only a mask', async () => {
    const source = createFakeSecretsSource(SAMPLE_SECRETS);
    // the old value exists on the "server"
    await source.replaceValues('sec-tg', [{ envId: null, value: VALUE }]);
    const app = await mount(source);
    fireEvent.click(await screen.findByRole('button', { name: 'Заменить значение секрета telegram-bot-token' }));
    const dialog = await dialogOf('Заменить значение: telegram-bot-token');
    expect(within(dialog).getByRole('img', { name: 'скрыто' }).textContent).toBe('••••••••');
    expectNoValue(app, VALUE);
    fireEvent.change(within(dialog).getByLabelText(/^Новое значение/), { target: { value: NEW_VALUE } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    expect(source.sentValueFor('sec-tg', null)).toBe(NEW_VALUE);
    expect(notice()).toContain('Значение секрета «telegram-bot-token» заменено');
    expectNoValue(app, VALUE, NEW_VALUE);
    // reopening starts from an empty field
    fireEvent.click(screen.getByRole('button', { name: 'Заменить значение секрета telegram-bot-token' }));
    const again = await dialogOf('Заменить значение: telegram-bot-token');
    expect((within(again).getByLabelText<HTMLInputElement>(/^Новое значение/)).value).toBe('');
  });

  it('a login secret sends user:password and clears both fields', async () => {
    const source = createFakeSecretsSource(SAMPLE_SECRETS);
    const app = await mount(source);
    const dialog = await openCreate();
    fireEvent.change(within(dialog).getByLabelText(/^Имя/), { target: { value: 'rmq' } });
    fireEvent.change(within(dialog).getByLabelText('Тип'), { target: { value: 'login' } });
    fireEvent.change(within(dialog).getByLabelText(/^Логин/), { target: { value: 'admin' } });
    fireEvent.change(within(dialog).getByLabelText(/^Пароль/), { target: { value: VALUE } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    expect(source.sentValueFor('sec-1', null)).toBe(`admin:${VALUE}`);
    expectNoValue(app, VALUE);
  });

  it('nothing can show a value: no reveal or toggle control in the list or in the dialogs, and every value field stays masked', async () => {
    await mount();
    await screen.findByText('pg-monitor-password');
    const list = screen.getAllByRole('button').map((b) => b.getAttribute('aria-label') ?? b.textContent ?? '');
    expect(list.filter((n) => /показ|reveal|show|copy|копир|eye|глаз/i.test(n))).toEqual([]);
    expect(document.querySelectorAll('input, textarea')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Заменить значение секрета telegram-bot-token' }));
    const dialog = await dialogOf('Заменить значение: telegram-bot-token');
    expect(within(dialog).getAllByRole('button').map((b) => b.textContent)).toEqual(['Отмена', 'Сохранить']);
    expect(dialog.querySelector('[aria-pressed]')).toBeNull();
    for (const el of dialog.querySelectorAll<HTMLInputElement>('input')) expect(el.type).toBe('password');
  });
});

describe('validation and the form', () => {
  it('the value fields are masked and hidden from password managers; no name or id says login or user', async () => {
    await mount();
    const dialog = await openCreate();
    const managerOff = (el: Element) => {
      expect(el.getAttribute('data-1p-ignore')).not.toBeNull();
      expect(el.getAttribute('data-lpignore')).toBe('true');
      expect(el.getAttribute('data-bwignore')).not.toBeNull();
      expect(el.getAttribute('data-form-type')).toBe('other');
      expect(el.getAttribute('spellcheck')).toBe('false');
    };
    const field = within(dialog).getByLabelText<HTMLInputElement>(/^Значение/);
    expect(field.type).toBe('password');
    expect(field.getAttribute('autocomplete')).toBe('new-password');
    managerOff(field);
    expect(dialog.querySelector('form')?.getAttribute('autocomplete')).toBe('off');
    fireEvent.change(within(dialog).getByLabelText('Тип'), { target: { value: 'ca_cert' } });
    const cert = within(dialog).getByLabelText(/^Значение/);
    expect(cert.tagName).toBe('TEXTAREA');
    expect(cert.getAttribute('autocomplete')).toBe('off');
    expect(cert.className).toContain('secrets-masked');
    managerOff(cert);
    fireEvent.change(within(dialog).getByLabelText('Тип'), { target: { value: 'login' } });
    const pass = within(dialog).getByLabelText<HTMLInputElement>(/^Пароль/);
    expect(pass.type).toBe('password');
    expect(pass.getAttribute('autocomplete')).toBe('new-password');
    managerOff(pass);
    managerOff(within(dialog).getByLabelText(/^Логин/));
    for (const el of dialog.querySelectorAll('input, textarea, select')) {
      expect(el.getAttribute('name') ?? '').not.toMatch(/login|user|pass/i);
      expect(el.id).not.toMatch(/login|user/i);
    }
  });

  it('an invalid name or an empty value is refused before any request, with a text and no value kept', async () => {
    const source = createFakeSecretsSource(SAMPLE_SECRETS);
    await mount(source);
    const dialog = await openCreate();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    expect(await within(dialog).findByText('Укажите имя')).toBeTruthy();
    expect(within(dialog).getByText('Укажите значение')).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText(/^Имя/), { target: { value: 'bad name!' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    expect(await within(dialog).findByText(/Имя: латиница/)).toBeTruthy();
    expect(source.calls).not.toContain('create');
  });

  it('a duplicate name is reported without echoing anything', async () => {
    await mount();
    const dialog = await openCreate();
    fireEvent.change(within(dialog).getByLabelText(/^Имя/), { target: { value: 'yc-root-ca' } });
    fireEvent.change(within(dialog).getByLabelText(/^Значение/), { target: { value: VALUE } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain('уже есть');
  });
});

describe('rotating a secret that has several values', () => {
  const pick = (dialog: HTMLElement, value: string) => { fireEvent.change(within(dialog).getByLabelText(/^Окружение/), { target: { value } }); };
  const open = async (source: SecretsSource) => {
    const app = await mount(source);
    fireEvent.click(await screen.findByRole('button', { name: 'Заменить значение секрета pg-monitor-password' }));
    return { app, dialog: await dialogOf('Заменить значение: pg-monitor-password') };
  };

  it('preselects nothing, offers only environments with a value, and refuses to save without a choice', async () => {
    const source = createFakeSecretsSource(SAMPLE_SECRETS);
    const { dialog } = await open(source);
    const select = within(dialog).getByLabelText<HTMLSelectElement>(/^Окружение/);
    expect(select.value).toBe('__none__');
    expect([...select.options].map((o) => o.textContent)).toEqual(['Выберите, что заменить', 'Все существующие значения (2)', 'production', 'staging']);
    expect([...select.options].some((o) => /по умолчанию/.test(o.textContent ?? ''))).toBe(false);
    fireEvent.change(within(dialog).getByLabelText(/^Новое значение/), { target: { value: NEW_VALUE } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    expect(await within(dialog).findByText('Выберите окружение')).toBeTruthy();
    expect(source.calls).not.toContain('replace');
  });

  it('"all existing values" writes one entry per existing environment and no default; the notice says what was replaced', async () => {
    const source = createFakeSecretsSource(SAMPLE_SECRETS);
    const { app, dialog } = await open(source);
    pick(dialog, '__all__');
    fireEvent.change(within(dialog).getByLabelText(/^Новое значение/), { target: { value: NEW_VALUE } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    expect(source.sentValueFor('sec-pg', '00000000-0000-4000-8000-0000000000b1')).toBe(NEW_VALUE);
    expect(source.sentValueFor('sec-pg', '00000000-0000-4000-8000-0000000000b2')).toBe(NEW_VALUE);
    expect(source.sentValueFor('sec-pg', null)).toBeUndefined();
    expect(notice()).toContain('заменены во всех окружениях с значением (2)');
    expectNoValue(app, NEW_VALUE);
  });

  it('one environment writes only that one and names it', async () => {
    const source = createFakeSecretsSource(SAMPLE_SECRETS);
    const { dialog } = await open(source);
    pick(dialog, '00000000-0000-4000-8000-0000000000b2');
    fireEvent.change(within(dialog).getByLabelText(/^Новое значение/), { target: { value: NEW_VALUE } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    expect(source.sentValueFor('sec-pg', '00000000-0000-4000-8000-0000000000b2')).toBe(NEW_VALUE);
    expect(source.sentValueFor('sec-pg', '00000000-0000-4000-8000-0000000000b1')).toBeUndefined();
    expect(source.sentValueFor('sec-pg', null)).toBeUndefined();
    expect(notice()).toBe('Значение секрета «pg-monitor-password» заменено: staging.');
  });

  it('a secret with a default and own values offers the default among the single choices, and the list shows both', async () => {
    const mixed: SecretRow = { id: 'sec-mix', name: 'mixed', type: 'token', usedBy: [], valueEnvIds: [null, '00000000-0000-4000-8000-0000000000b1'], updatedAt: '2026-12-01T10:00:00Z' };
    await mount(createFakeSecretsSource([mixed]));
    expect(await screen.findByText('все + production')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Заменить значение секрета mixed' }));
    const dialog = await dialogOf('Заменить значение: mixed');
    expect([...within(dialog).getByLabelText<HTMLSelectElement>(/^Окружение/).options].map((o) => o.textContent)).toEqual(['Выберите, что заменить', 'Все существующие значения (2)', 'Все окружения (по умолчанию)', 'production']);
  });
});

describe('rotating with unusual scopes', () => {
  const only = (id: string, valueEnvIds: SecretRow['valueEnvIds']): SecretRow => ({ id, name: id, type: 'token', usedBy: [], valueEnvIds, updatedAt: '2026-12-01T10:00:00Z' });

  it('a value only in an environment the session does not know: an "unavailable" option, preselected, and it is what gets written', async () => {
    const source = createFakeSecretsSource([only('ghost', ['e-hidden'])]);
    await mount(source);
    fireEvent.click(await screen.findByRole('button', { name: 'Заменить значение секрета ghost' }));
    const dialog = await dialogOf('Заменить значение: ghost');
    const select = within(dialog).getByLabelText<HTMLSelectElement>(/^Окружение/);
    expect([...select.options].map((o) => o.textContent)).toEqual(['1 недоступное']);
    expect(select.value).toBe('__unknown__');
    fireEvent.change(within(dialog).getByLabelText(/^Новое значение/), { target: { value: NEW_VALUE } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    expect(source.sentValueFor('ghost', 'e-hidden')).toBe(NEW_VALUE);
    expect(source.sentValueFor('ghost', null)).toBeUndefined();
    expect(notice()).toBe('Значение секрета «ghost» заменено: 1 недоступное.');
  });

  it('known and unknown environments together: "all existing (3)" writes exactly the three, the single options name the known ones and the group', async () => {
    const source = createFakeSecretsSource([only('mix', ['00000000-0000-4000-8000-0000000000b1', 'e-x', 'e-y'])]);
    await mount(source);
    fireEvent.click(await screen.findByRole('button', { name: 'Заменить значение секрета mix' }));
    const dialog = await dialogOf('Заменить значение: mix');
    const select = within(dialog).getByLabelText<HTMLSelectElement>(/^Окружение/);
    expect([...select.options].map((o) => o.textContent)).toEqual(['Выберите, что заменить', 'Все существующие значения (3)', 'production', '2 недоступных']);
    fireEvent.change(select, { target: { value: '__all__' } });
    fireEvent.change(within(dialog).getByLabelText(/^Новое значение/), { target: { value: NEW_VALUE } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    for (const id of ['00000000-0000-4000-8000-0000000000b1', 'e-x', 'e-y']) expect(source.sentValueFor('mix', id)).toBe(NEW_VALUE);
    expect(source.sentValueFor('mix', null)).toBeUndefined();
    expect(notice()).toContain('(3)');
  });

  it('a secret whose only value is the default: one option, preselected, writes the default', async () => {
    const source = createFakeSecretsSource([only('dflt', [null])]);
    await mount(source);
    fireEvent.click(await screen.findByRole('button', { name: 'Заменить значение секрета dflt' }));
    const dialog = await dialogOf('Заменить значение: dflt');
    const select = within(dialog).getByLabelText<HTMLSelectElement>(/^Окружение/);
    expect([...select.options].map((o) => o.textContent)).toEqual(['Все окружения (по умолчанию)']);
    fireEvent.change(within(dialog).getByLabelText(/^Новое значение/), { target: { value: NEW_VALUE } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    expect(source.sentValueFor('dflt', null)).toBe(NEW_VALUE);
    expect(source.sentValueFor('dflt', '00000000-0000-4000-8000-0000000000b1')).toBeUndefined();
  });
});

describe('an unknown outcome', () => {
  const timeout = () => Object.assign(new Error('timeout'), { name: 'TimeoutError', mayHaveBeenApplied: true });

  it('create: says it MAY be saved (not "not saved") and reads the list again', async () => {
    const base = createFakeSecretsSource(SAMPLE_SECRETS);
    const source: SecretsSource = { ...base, create: () => Promise.reject(timeout()) };
    await mount(source);
    const dialog = await openCreate();
    fireEvent.change(within(dialog).getByLabelText(/^Имя/), { target: { value: 'maybe' } });
    fireEvent.change(within(dialog).getByLabelText(/^Значение/), { target: { value: VALUE } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toContain('возможно, изменение уже сохранено');
    expect(alert.textContent).not.toContain('не сохранено');
    await waitFor(() => { expect(base.calls.filter((c) => c === 'list').length).toBeGreaterThanOrEqual(2); });
  });

  it('a 5xx on rotate and on delete is also unknown; a plain 4xx is a definite refusal', async () => {
    const base = createFakeSecretsSource(SAMPLE_SECRETS);
    const server = () => new ApiError({ code: 'internal', status: 500, message: 'x' } as never);
    await mount({ ...base, replaceValues: () => Promise.reject(server()), remove: () => Promise.reject(server()) });
    fireEvent.click(await screen.findByRole('button', { name: 'Заменить значение секрета telegram-bot-token' }));
    const dialog = await dialogOf('Заменить значение: telegram-bot-token');
    fireEvent.change(within(dialog).getByLabelText(/^Новое значение/), { target: { value: VALUE } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain('возможно');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Отмена' }));
    fireEvent.click(screen.getByRole('button', { name: 'Удалить секрет telegram-bot-token' }));
    const del = await screen.findByRole('alertdialog');
    fireEvent.click(within(del).getByRole('button', { name: 'Удалить секрет' }));
    expect(await within(del).findByText(/возможно, секрет уже удалён/)).toBeTruthy();
  });
});

describe('login user name', () => {
  it('refuses a colon and control characters before any request', async () => {
    const source = createFakeSecretsSource(SAMPLE_SECRETS);
    await mount(source);
    const dialog = await openCreate();
    fireEvent.change(within(dialog).getByLabelText(/^Имя/), { target: { value: 'rmq2' } });
    fireEvent.change(within(dialog).getByLabelText('Тип'), { target: { value: 'login' } });
    fireEvent.change(within(dialog).getByLabelText(/^Пароль/), { target: { value: VALUE } });
    fireEvent.change(within(dialog).getByLabelText(/^Логин/), { target: { value: 'ad\u0007min' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    expect(await within(dialog).findByText('В логине не должно быть управляющих знаков')).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText(/^Логин/), { target: { value: 'a:b' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Сохранить' }));
    expect(await within(dialog).findByText('В логине не должно быть двоеточия')).toBeTruthy();
    expect(source.calls).not.toContain('create');
  });
});

describe('delete', () => {
  it('asks for confirmation, warns when checks use the secret and deletes only after the confirmation', async () => {
    const source = createFakeSecretsSource(SAMPLE_SECRETS);
    await mount(source);
    fireEvent.click(await screen.findByRole('button', { name: 'Удалить секрет yc-root-ca' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Удалить секрет yc-root-ca?' });
    expect(within(dialog).getByText(/используется в 3 проверках/)).toBeTruthy();
    expect(source.calls).not.toContain('remove');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Отмена' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(source.calls).not.toContain('remove');

    fireEvent.click(screen.getByRole('button', { name: 'Удалить секрет yc-root-ca' }));
    const again = await screen.findByRole('alertdialog');
    fireEvent.click(within(again).getByRole('button', { name: 'Удалить секрет' }));
    await waitFor(() => { expect(screen.queryByText('yc-root-ca')).toBeNull(); });
    expect(source.calls).toContain('remove');
    expect(notice()).toContain('Секрет «yc-root-ca» удалён.');
  });

  it('no usage warning for a secret nobody uses; the plural follows the count', async () => {
    await mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Удалить секрет telegram-bot-token' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).queryByText(/используется в/)).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Отмена' }));
    fireEvent.click(screen.getByRole('button', { name: 'Удалить секрет gateway-health-token' }));
    expect(await screen.findByText(/используется в 1 проверке\./)).toBeTruthy();
  });

  it('a failed delete says so and keeps the dialog and the row', async () => {
    const base = createFakeSecretsSource(SAMPLE_SECRETS);
    await mount({ ...base, remove: () => Promise.reject(new Error('down')) });
    fireEvent.click(await screen.findByRole('button', { name: 'Удалить секрет redis-password' }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Удалить секрет' }));
    expect(await within(dialog).findByText('Не получилось удалить секрет. Попробуйте ещё раз.')).toBeTruthy();
    expect(screen.getAllByText('redis-password').length).toBeGreaterThan(0);
  });
});

describe('role and environment scope (deny by default)', () => {
  const FORBIDDEN = 'Нет доступа';
  const cases: [string, RoleOptions][] = [
    ['viewer', { role: 'viewer', unrestrictedScope: true }],
    ['engineer', { role: 'engineer', unrestrictedScope: true }],
    ['an unknown role', { role: 'superuser', unrestrictedScope: true }],
    ['an empty role', { role: '', unrestrictedScope: true }],
    ['an admin limited to some environments', { role: 'admin', unrestrictedScope: false }],
    ['an owner limited to some environments', { role: 'owner', unrestrictedScope: false }],
  ];
  it.each(cases)('%s: the screen is refused, nothing is requested and no control is offered', async (_name, role) => {
    const source = createFakeSecretsSource(SAMPLE_SECRETS);
    await mount(source, role);
    expect(await screen.findByRole('heading', { name: new RegExp(FORBIDDEN) })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Секрет' })).toBeNull();
    expect(source.calls).toEqual([]);
    expect(screen.queryByText('pg-monitor-password')).toBeNull();
  });

  it.each([['owner'], ['admin']])('%s with an unrestricted scope may manage secrets', async (role) => {
    await mount(createFakeSecretsSource(SAMPLE_SECRETS), { role, unrestrictedScope: true });
    expect(await screen.findByRole('button', { name: 'Секрет' })).toBeTruthy();
    expect(await screen.findByText('pg-monitor-password')).toBeTruthy();
  });

  it('the route itself is closed to an engineer and to a limited admin (the lazy screen is not even fetched), open to an admin', async () => {
    await renderProbe(null, { role: 'engineer', unrestrictedScope: true }, { path: '/settings/secrets', boot: { loaders } });
    expect(await screen.findByRole('heading', { name: 'Нет доступа' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Секреты' })).toBeNull();
    cleanup();
    await renderProbe(null, { role: 'admin', unrestrictedScope: false }, { path: '/settings/secrets', boot: { loaders } });
    expect(await screen.findByRole('heading', { name: 'Нет доступа' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Секреты' })).toBeNull();
    cleanup();
    await renderProbe(null, { role: 'admin', unrestrictedScope: true }, { path: '/settings/secrets', boot: { loaders } });
    expect(await screen.findByRole('heading', { name: 'Секреты' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Нет доступа' })).toBeNull();
    expect((await screen.findAllByRole('link', { name: 'Секреты' })).length).toBeGreaterThan(0);
  });
});

describe('loading, empty and error', () => {
  it('shows a quiet loading line first', async () => {
    await mount(createFakeSecretsSource(SAMPLE_SECRETS, { delayMs: 60 }));
    expect((await screen.findByText('Загружаем секреты…')).getAttribute('role')).toBe('status');
    expect(await screen.findByText('pg-monitor-password')).toBeTruthy();
    expect(screen.queryByText('Загружаем секреты…')).toBeNull();
  });

  it('empty: says what a secret is and offers the first one', async () => {
    await mount(createFakeSecretsSource([]));
    expect(await screen.findByRole('heading', { name: 'Секретов пока нет' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Добавить секрет' }));
    expect(await dialogOf('Новый секрет')).toBeTruthy();
  });

  it('a 403 on the list is the forbidden screen, not a server error, and is not retried', async () => {
    const source = createFakeSecretsSource(SAMPLE_SECRETS, { fail: () => new ApiError({ code: 'forbidden', status: 403, message: 'no' }) });
    await mount(source);
    expect(await screen.findByRole('heading', { name: 'Нет доступа' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Повторить' })).toBeNull();
    expect(source.calls).toEqual(['list']);
  });

  it('error: a screen with a retry that loads the list', async () => {
    let broken = true;
    const source = createFakeSecretsSource(SAMPLE_SECRETS, { fail: (a) => (broken && a === 'list' ? new Error('503') : null) });
    await mount(source);
    const retry = await screen.findByRole('button', { name: 'Повторить' }, { timeout: 4000 });
    broken = false;
    fireEvent.click(retry);
    expect(await screen.findByText('pg-monitor-password')).toBeTruthy();
  });
});

describe('dialog focus and keyboard', () => {
  it('focus moves into the dialog, Tab stays inside, Escape closes it and returns the focus to the button that opened it', async () => {
    await mount();
    const add = await screen.findByRole('button', { name: 'Секрет' });
    add.focus();
    fireEvent.click(add);
    const dialog = await dialogOf('Новый секрет');
    await waitFor(() => { expect(dialog.contains(document.activeElement)).toBe(true); });
    const tabbables = [...dialog.querySelectorAll<HTMLElement>('input, select, textarea, button')].filter((e) => !e.hasAttribute('disabled'));
    const last = tabbables[tabbables.length - 1];
    last?.focus();
    fireEvent.keyDown(last ?? dialog, { key: 'Tab' });
    expect(dialog.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(document.activeElement ?? dialog, { key: 'Escape' });
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    expect(document.activeElement).toBe(add);
  });

  it('the page behind an open dialog is inert, and a delete confirmation starts on "Отмена" (the safe answer)', async () => {
    await mount();
    const opener = await screen.findByRole('button', { name: 'Удалить секрет redis-password' });
    opener.focus();
    fireEvent.click(opener);
    const dialog = await screen.findByRole('alertdialog');
    await waitFor(() => { expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Отмена' })); });
    fireEvent.keyDown(document.activeElement ?? dialog, { key: 'Escape' });
    await waitFor(() => { expect(screen.queryByRole('alertdialog')).toBeNull(); });
    expect(document.activeElement).toBe(opener);
  });

  it('Enter in a field submits the form', async () => {
    const source = createFakeSecretsSource(SAMPLE_SECRETS);
    await mount(source);
    const dialog = await openCreate();
    fireEvent.change(within(dialog).getByLabelText(/^Имя/), { target: { value: 'enter-key' } });
    fireEvent.change(within(dialog).getByLabelText(/^Значение/), { target: { value: VALUE } });
    fireEvent.submit(dialog.querySelector('form') as HTMLFormElement);
    await waitFor(() => { expect(source.calls).toContain('create'); });
  });
});

describe('the list', () => {
  it('shows name, type, usage, environments and date as the mockup does; environments come from the session', async () => {
    await mount();
    const row = (await screen.findByText('pg-monitor-password')).closest('tr');
    if (row === null) throw new Error('row');
    expect(within(row).getByText('Пароль')).toBeTruthy();
    expect(within(row).getByText('2 проверки')).toBeTruthy();
    expect(within(row).getByText('production · staging')).toBeTruthy();
    const ca = screen.getByText('yc-root-ca').closest('tr');
    expect(within(ca as HTMLElement).getByText('все')).toBeTruthy();
    expect(within(ca as HTMLElement).getByText('CA-сертификат')).toBeTruthy();
    expect(screen.getByText('не используется')).toBeTruthy();
    expect(screen.getByRole('table', { name: 'Секреты компании' })).toBeTruthy();
  });

  it('English messages', async () => {
    await mount(createFakeSecretsSource(SAMPLE_SECRETS), { ...OWNER, locale: 'en' });
    expect(await screen.findByRole('heading', { name: 'Secrets' })).toBeTruthy();
    expect(await screen.findByRole('button', { name: 'Delete secret telegram-bot-token' })).toBeTruthy();
    expect(screen.getByText('2 checks')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Secret' }));
    const dialog = await dialogOf('New secret');
    expect(within(dialog).getByLabelText(/^Value/)).toBeTruthy();
  });
});

describe('the source', () => {
  const ROW = { id: '11111111-1111-4111-8111-111111111111', name: 'db-pass', type: 'password', used_by: [], value_env_ids: [null], updated_at: '2026-12-01T10:00:00.000Z' };

  it('copies only the known fields: a value a server should not send never enters the app', () => {
    const row = parseSecret({ ...ROW, value: VALUE, secret: VALUE }) as SecretRow;
    expect(JSON.stringify(row)).not.toContain(VALUE);
    expect(Object.keys(row).sort()).toEqual(['id', 'name', 'type', 'updatedAt', 'usedBy', 'valueEnvIds']);
  });

  it('skips a malformed row and refuses a body that is not a list', () => {
    expect(parseSecretList([ROW, { id: 'x' }, null])).toHaveLength(1);
    expect(() => parseSecretList({ items: [] })).toThrow(TypeError);
    expect(parseSecret({ ...ROW, type: 'quantum' })?.type).toBe('quantum');
  });

  it('talks to /secrets with the documented verbs and a body shaped by the contract', async () => {
    const request = vi.fn((o: { parse: (raw: unknown) => unknown }) => Promise.resolve(o.parse(ROW)));
    const http = createHttpSecretsSource({ request } as never);
    await http.create({ name: 'db-pass', type: 'password', values: [{ envId: null, value: VALUE }] }, 'key-123456789');
    await http.replaceValues(ROW.id, [{ envId: 'e1', value: NEW_VALUE }]);
    const calls = request.mock.calls as unknown as [Record<string, unknown>][];
    expect(calls[0]?.[0]).toMatchObject({ method: 'POST', path: '/secrets', idempotencyKey: 'key-123456789', body: { name: 'db-pass', type: 'password', values: [{ env_id: null, value: VALUE }] } });
    expect(calls[1]?.[0]).toMatchObject({ method: 'PATCH', path: `/secrets/${ROW.id}`, body: { values: [{ env_id: 'e1', value: NEW_VALUE }] } });
  });
});
