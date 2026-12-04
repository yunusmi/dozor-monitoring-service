import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { createFakeAdminApi, FAKE_COMPANIES } from './api/fake';
import { AdminApiError, type AdminApi, type AdminRequest, type RegionFilter } from './api/types';

const KEY = `dz_op_${'A'.repeat(43)}`;

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
});

async function signIn(api: AdminApi, key = KEY): Promise<void> {
  render(<App api={api} />);
  fireEvent.change(screen.getByLabelText('Ключ оператора'), { target: { value: key } });
  fireEvent.click(screen.getByRole('button', { name: 'Войти' }));
  await screen.findByRole('navigation', { name: 'Разделы оператора' });
}

const openHealth = (): void => {
  fireEvent.click(screen.getByRole('button', { name: 'Здоровье Dozor' }));
};

const failing = (code: AdminApiError['code'], extra: Partial<AdminApi> = {}): AdminApi => ({
  health: () => Promise.reject(new AdminApiError(code)),
  companies: () => Promise.reject(new AdminApiError(code)),
  ...extra,
});

describe('sign-in and the operator credential', () => {
  it('asks for a key first and calls no API', () => {
    const api = createFakeAdminApi();
    const spy = vi.spyOn(api, 'companies');
    render(<App api={api} />);
    expect(screen.getByRole('heading', { name: 'Вход оператора' })).toBeTruthy();
    expect(spy).not.toHaveBeenCalled();
  });

  it('a malformed key is refused on the spot, without a request', () => {
    const api = createFakeAdminApi();
    const spy = vi.spyOn(api, 'companies');
    render(<App api={api} />);
    for (const bad of ['', 'dz_op_short', `dz_op_${'A'.repeat(44)}`, `dz_ak_${'A'.repeat(43)}`, `dz_op_${'A'.repeat(42)}!`]) {
      fireEvent.change(screen.getByLabelText('Ключ оператора'), { target: { value: bad } });
      fireEvent.click(screen.getByRole('button', { name: 'Войти' }));
      expect(screen.getByText('Это не похоже на ключ оператора.')).toBeTruthy();
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it('the key field hides the key and is not remembered by the browser', () => {
    render(<App api={createFakeAdminApi()} />);
    const input = screen.getByLabelText('Ключ оператора');
    expect(input.getAttribute('type')).toBe('password');
    expect(input.getAttribute('autocomplete')).toBe('off');
  });

  it('the key is sent to the API but never stored in the browser', async () => {
    const seen: string[] = [];
    const api = createFakeAdminApi();
    const inner = api.companies.bind(api);
    await signIn({ ...api, companies: (request: AdminRequest, query: { region: RegionFilter }) => { seen.push(request.credential); return inner(request, query); } });
    await screen.findByText('PadelApp');
    expect(seen).toContain(KEY);
    expect(JSON.stringify({ ...localStorage })).not.toContain('dz_op_');
    expect(JSON.stringify({ ...sessionStorage })).not.toContain('dz_op_');
    expect(document.cookie).not.toContain('dz_op_');
    expect(document.body.innerHTML).not.toContain(KEY);
    expect(window.location.href).not.toContain('dz_op_');
  });

  it('a key the server does not accept returns to the sign-in with a notice', async () => {
    render(<App api={failing('unauthenticated')} />);
    fireEvent.change(screen.getByLabelText('Ключ оператора'), { target: { value: KEY } });
    fireEvent.click(screen.getByRole('button', { name: 'Войти' }));
    expect(await screen.findByText('Ключ не принят.')).toBeTruthy();
    expect(screen.queryByRole('navigation')).toBeNull();
  });

  it('sign out returns to the sign-in and forgets the data', async () => {
    await signIn(createFakeAdminApi());
    await screen.findByText('PadelApp');
    fireEvent.click(screen.getByRole('button', { name: 'Выйти' }));
    expect(screen.getByRole('heading', { name: 'Вход оператора' })).toBeTruthy();
    expect(screen.queryByText('PadelApp')).toBeNull();
  });
});

describe('companies (Q5)', () => {
  it('shows aggregates and the totals; a suspicious company is marked, a quiet one is not', async () => {
    await signIn(createFakeAdminApi());
    const table = await screen.findByRole('table', { name: 'Компании: только сводные данные' });
    expect(within(table).getAllByRole('row')).toHaveLength(7);
    const scanner = within(table).getByText('scan-bot-4471').closest('tr');
    expect(scanner?.textContent).toContain('подозрение: сканер');
    expect(scanner?.textContent).toContain('подозрение: сотни проверок сразу');
    const quiet = within(table).getByText('PadelApp').closest('tr');
    expect(quiet?.textContent).toContain('активна');
    expect(quiet?.textContent).not.toContain('подозрение');
    expect(screen.getByText('1 284'.replace(' ', ' '))).toBeTruthy();
  });

  it('asks the API for the chosen region', async () => {
    const api = createFakeAdminApi();
    const regions: RegionFilter[] = [];
    const inner = api.companies.bind(api);
    await signIn({ ...api, companies: (request, query) => { regions.push(query.region); return inner(request, query); } });
    await screen.findByText('PadelApp');
    fireEvent.click(screen.getByLabelText('EU · Франкфурт'));
    expect(await screen.findByText('Kinetic Labs')).toBeTruthy();
    expect(screen.queryByText('PadelApp')).toBeNull();
    expect(regions).toEqual(['all', 'eu']);
  });

  it('unreadable counts are dashes, not zeros', async () => {
    await signIn(createFakeAdminApi({ companies: { totals: {}, companies: [{ id: 'a', name: 'Alpha', checks: 'many', flags: [] }] } }));
    const row = (await screen.findByText('Alpha')).closest('tr');
    expect(row?.textContent).toContain('—');
    expect(row?.textContent).not.toMatch(/\b0\b/);
    expect(row?.textContent).toContain('нет данных');
  });

  it('empty list: an empty state, not an empty table', async () => {
    await signIn(createFakeAdminApi({ companies: { totals: { companies: 0 }, companies: [] } }));
    expect(await screen.findByRole('heading', { name: 'Компаний нет' })).toBeTruthy();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('loading, then an error with a retry that works', async () => {
    let attempt = 0;
    const api = createFakeAdminApi();
    const inner = api.companies.bind(api);
    await signIn({ ...api, companies: (request, query) => (attempt++ === 0 ? Promise.reject(new AdminApiError('unavailable')) : inner(request, query)) });
    expect(await screen.findByText('Не удалось загрузить данные')).toBeTruthy();
    expect(screen.getByText('Сервер не отвечает. Попробуйте ещё раз.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
    expect(await screen.findByText('PadelApp')).toBeTruthy();
  });

  it('shows the loading state while waiting', async () => {
    render(<App api={{ ...createFakeAdminApi(), companies: () => new Promise(() => undefined) }} />);
    fireEvent.change(screen.getByLabelText('Ключ оператора'), { target: { value: KEY } });
    fireEvent.click(screen.getByRole('button', { name: 'Войти' }));
    expect((await screen.findByRole('status')).textContent).toBe('Загрузка…');
  });

  it('an unreadable answer is an error, not an empty list', async () => {
    await signIn(createFakeAdminApi({ companies: { companies: 'oops' } }));
    expect(await screen.findByText('Ответ сервера не удалось прочитать. Данные не показаны.')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Компаний нет' })).toBeNull();
  });

  it('says when the list is cut', async () => {
    const companies = Array.from({ length: 1001 }, (_, i) => ({ id: String(i), name: `c${String(i)}` }));
    await signIn(createFakeAdminApi({ companies: { totals: {}, companies } }));
    expect(await screen.findByText('Показаны не все компании: список обрезан.')).toBeTruthy();
  });

  it('a company without a flags field is marked as unreadable, not clean', async () => {
    await signIn(createFakeAdminApi({ companies: { companies: [{ id: 'a', name: 'Alpha', state: 'active' }] } }));
    const row = (await screen.findByText('Alpha')).closest('tr');
    expect(row?.textContent).toContain('подозрение: сигналы не прочитаны');
  });

  it('never shows details of checks that an answer happens to carry', async () => {
    const [first] = (FAKE_COMPANIES as { companies: object[] }).companies;
    await signIn(createFakeAdminApi({ companies: { companies: [{ ...first, checkList: [{ url: 'https://leak.example/health' }] }] } }));
    await screen.findByText('PadelApp');
    expect(document.body.textContent).not.toContain('leak.example');
  });
});

describe('health of Dozor (Q4)', () => {
  it('shows each part; a problem is marked, the unknown is honest', async () => {
    await signIn(createFakeAdminApi());
    openHealth();
    expect(await screen.findByRole('heading', { name: 'Состояние сервера Dozor' })).toBeTruthy();
    const agents = (await screen.findByText('Агенты')).closest('section');
    expect(agents?.textContent).toContain('Перебои');
    expect(agents?.textContent).toContain('агент не на связи');
    const backups = screen.getByText('Бэкапы').closest('section');
    expect(backups?.textContent).toContain('Нет данных');
    expect(backups?.textContent).toContain('не ответил вовремя');
    expect(within(backups as HTMLElement).getByRole('img', { name: 'Нет данных' })).toBeTruthy();
    expect(screen.queryByText('Все части сообщают, что работают.')).toBeNull();
    expect(screen.getByText('О некоторых частях нет данных')).toBeTruthy();
  });

  it('nothing reporting is NOT all well', async () => {
    await signIn(createFakeAdminApi({ health: { state: 'ok', components: [] } }));
    openHealth();
    expect(await screen.findByRole('heading', { name: 'Ни одна часть не сообщает о себе' })).toBeTruthy();
    expect(screen.queryByText('Все части сообщают, что работают.')).toBeNull();
  });

  it('all parts ok: one quiet line, no banner', async () => {
    await signIn(createFakeAdminApi({ health: { state: 'ok', components: [{ name: 'api', state: 'ok' }, { name: 'redis', state: 'ok' }] } }));
    openHealth();
    expect(await screen.findByText('Все части сообщают, что работают.')).toBeTruthy();
    expect(screen.getAllByRole('img', { name: 'Работает' })).toHaveLength(2);
  });

  it('a part that is down raises the problem banner even if the answer says ok', async () => {
    await signIn(createFakeAdminApi({ health: { state: 'ok', components: [{ name: 'postgres', state: 'down', code: 'probe_failed' }] } }));
    openHealth();
    expect(await screen.findByText('Есть части, которые не работают')).toBeTruthy();
    expect(screen.getByRole('img', { name: 'Не работает' })).toBeTruthy();
    expect(screen.queryByText('Все части сообщают, что работают.')).toBeNull();
  });

  it('a new probe name or code is shown as it is, not blank', async () => {
    await signIn(createFakeAdminApi({ health: { state: 'degraded', components: [{ name: 'disk_space', state: 'degraded', code: 'nearly_full' }] } }));
    openHealth();
    expect(await screen.findByText('disk_space')).toBeTruthy();
    expect(screen.getByText('nearly_full')).toBeTruthy();
  });

  it('an error shows a retry; an earlier answer stays under it after a failed refresh', async () => {
    let attempt = 0;
    const api = createFakeAdminApi({ health: { state: 'ok', components: [{ name: 'api', state: 'ok' }] } });
    const inner = api.health.bind(api);
    await signIn({ ...api, health: (request) => (attempt++ === 0 ? inner(request) : Promise.reject(new AdminApiError('unavailable'))) });
    openHealth();
    await screen.findByText('Все части сообщают, что работают.');
    fireEvent.click(screen.getByRole('button', { name: 'Обновить' }));
    expect(await screen.findByText('Не удалось загрузить данные')).toBeTruthy();
    expect(screen.getByText('API')).toBeTruthy();
    expect(screen.getByText('Данные устарели')).toBeTruthy();
    expect(document.querySelector('[data-stale="true"]')).not.toBeNull();
    expect(screen.queryByText('Все части сообщают, что работают.')).toBeNull();
  });

  it('an unknown part has an attention card, not a quiet one; an ok part has none', async () => {
    await signIn(createFakeAdminApi({ health: { state: 'ok', components: [{ name: 'api', state: 'ok' }, { name: 'backups', state: 'unknown', code: 'timeout' }] } }));
    openHealth();
    const unknown = (await screen.findByText('Бэкапы')).closest('section');
    expect(unknown?.className).toContain('dz-card-problem');
    expect(screen.getByText('API').closest('section')?.className).not.toContain('dz-card-problem');
  });

  it('an invalid answer shows the error and no green', async () => {
    await signIn(createFakeAdminApi({ health: { state: 'ok' } }));
    openHealth();
    expect(await screen.findByText('Ответ сервера не удалось прочитать. Данные не показаны.')).toBeTruthy();
    expect(screen.queryByText('Все части сообщают, что работают.')).toBeNull();
  });
});

describe('session end', () => {
  it('cancels in-flight queries before the cache is cleared', async () => {
    const order: string[] = [];
    const cancel = vi.spyOn(QueryClient.prototype, 'cancelQueries').mockImplementation(() => { order.push('cancel'); return Promise.resolve(); });
    const clear = vi.spyOn(QueryClient.prototype, 'clear').mockImplementation(() => { order.push('clear'); });
    try {
      await signIn(createFakeAdminApi());
      await screen.findByText('PadelApp');
      fireEvent.click(screen.getByRole('button', { name: 'Выйти' }));
      expect(order).toEqual(['cancel', 'clear']);
    } finally {
      cancel.mockRestore();
      clear.mockRestore();
    }
  });
});

describe('language', () => {
  it('keeps <html lang> in step with the locale', async () => {
    await signIn(createFakeAdminApi());
    expect(document.documentElement.lang).toBe('ru');
    fireEvent.click(screen.getByRole('button', { name: 'Язык: en' }));
    expect(document.documentElement.lang).toBe('en');
  });

  it('switches to English and back', async () => {
    await signIn(createFakeAdminApi());
    await screen.findByText('PadelApp');
    fireEvent.click(screen.getByRole('button', { name: 'Язык: en' }));
    expect(screen.getByRole('heading', { name: 'Companies' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Language: ru' }));
    expect(screen.getByRole('heading', { name: 'Компании' })).toBeTruthy();
  });
});
