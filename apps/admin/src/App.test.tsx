import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { createFakeAdminApi, FAKE_COMPANIES, FAKE_ORG, FAKE_TOTALS } from './api/fake';
import { AdminApiError, type AdminApi, type AdminRequest, type PageQuery, type RegionFilter } from './api/types';
import { failing, KEY, open, signIn } from './testing';

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
});

const openHealth = (): void => {
  open('Здоровье Dozor');
};

const companiesPage = (rows: unknown[], extra: object = {}): unknown => ({ totals: FAKE_TOTALS, companies: rows, next_cursor: null, window_days: 30, ...extra });
const healthOf = (components: unknown[], state = 'ok', unmonitored: string[] = []): unknown => ({ state, components, unmonitored, checked_at: '2026-12-24T09:00:00.000Z' });

describe('sign-in and the operator credential', () => {
  it('asks for a key first and calls no API', () => {
    const api = createFakeAdminApi();
    const spy = vi.spyOn(api, 'companies');
    render(<App api={api} />);
    expect(screen.getByRole('heading', { name: 'Вход оператора' })).toBeTruthy();
    expect(document.querySelector('.adm-signin .dz-mark-small')).toBeTruthy();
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
    await signIn({ ...api, companies: (request: AdminRequest, query: PageQuery & { region: RegionFilter }) => { seen.push(request.credential); return inner(request, query); } });
    expect(document.querySelector('.adm-brand .dz-mark-small')).toBeTruthy();
    await screen.findByText('CompanyApp');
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
    await screen.findByText('CompanyApp');
    fireEvent.click(screen.getByRole('button', { name: 'Выйти' }));
    expect(screen.getByRole('heading', { name: 'Вход оператора' })).toBeTruthy();
    expect(screen.queryByText('CompanyApp')).toBeNull();
  });
});

describe('navigation', () => {
  it('has the Q5 sections in the order of the mockup, then health', async () => {
    await signIn(createFakeAdminApi());
    const nav = screen.getByRole('navigation', { name: 'Разделы оператора' });
    const labels = within(nav).getAllByRole('button').map((b) => b.textContent);
    expect(labels.slice(0, 6)).toEqual(['Компании', 'Нагрузка', 'Регионы и пробы', 'Абузы и лимиты', 'Аудит админов', 'Здоровье Dozor']);
    expect(within(nav).getByRole('button', { name: 'Компании' }).getAttribute('aria-current')).toBe('page');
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
    const quiet = within(table).getByText('CompanyApp').closest('tr');
    expect(quiet?.textContent).toContain('активна');
    expect(quiet?.textContent).not.toContain('подозрение');
    expect(within(table).getByText('nomad-dev').closest('tr')?.textContent).toContain('неактивна');
    expect(within(table).getByRole('columnheader', { name: 'Инцид./30д' })).toBeTruthy();
  });

  it('the KPIs read the contract totals: companies, both measures of active, deliveries by channel, runs per region', async () => {
    await signIn(createFakeAdminApi());
    await screen.findByText('CompanyApp');
    expect(screen.getByText('1 284')).toBeTruthy();
    expect(screen.getByText('+86 за 30 дн')).toBeTruthy();
    expect(screen.getByText('Активных за 7 дн')).toBeTruthy();
    expect(screen.getByText('812 · 790')).toBeTruthy();
    expect(screen.getByText('по входам · по изменениям')).toBeTruthy();
    expect(screen.getByText('Отправок алертов за 24 ч')).toBeTruthy();
    expect(screen.getByText('3 920')).toBeTruthy();
    expect(screen.getByText('push 61% · Telegram 34% · email 5%')).toBeTruthy();
    expect(screen.getByText('41 000')).toBeTruthy();
    expect(screen.getByText('РФ · Москва 58% · EU · Франкфурт 42%')).toBeTruthy();
  });

  it('asks the API for the chosen region, `all` included, and explains the scope of delivery totals', async () => {
    const api = createFakeAdminApi();
    const regions: RegionFilter[] = [];
    const inner = api.companies.bind(api);
    await signIn({ ...api, companies: (request, query) => { regions.push(query.region); return inner(request, query); } });
    await screen.findByText('CompanyApp');
    expect(screen.queryByText(/по всей платформе/)).toBeNull();
    fireEvent.click(screen.getByLabelText('EU · Франкфурт'));
    expect(await screen.findByText('Kinetic Labs')).toBeTruthy();
    expect(screen.queryByText('CompanyApp')).toBeNull();
    expect(regions).toEqual(['all', 'eu']);
    expect(screen.getByText(/по всей платформе/)).toBeTruthy();
  });

  it('unreadable counts are dashes, not zeros', async () => {
    await signIn(createFakeAdminApi({ companies: { totals: {}, companies: [{ id: FAKE_ORG.romashka, name: 'Alpha', checks: 'many', flags: [] }], next_cursor: null } }));
    const row = (await screen.findByText('Alpha')).closest('tr');
    expect(row?.textContent).toContain('—');
    expect(row?.textContent).not.toMatch(/\b0\b/);
    expect(row?.textContent).toContain('нет данных');
    expect(screen.getByRole('columnheader', { name: 'Инцид.' })).toBeTruthy();
  });

  it('empty list: an empty state, not an empty table', async () => {
    await signIn(createFakeAdminApi({ companies: companiesPage([]) }));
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
    expect(await screen.findByText('CompanyApp')).toBeTruthy();
  });

  it('a route the key may not use shows "not available for this key"', async () => {
    await signIn(failing('not_found'));
    expect(await screen.findByText('Раздел недоступен для этого ключа.')).toBeTruthy();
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

  it('more pages: "show more" asks with next_cursor and appends; the last page has no button', async () => {
    const second = '0b6f2c1e-1111-4a8e-9a51-0000000000ff';
    const cursors: (string | null | undefined)[] = [];
    const api: AdminApi = {
      ...createFakeAdminApi(),
      companies: (_request, query) => {
        cursors.push(query.cursor);
        if (query.cursor === FAKE_ORG.company) return Promise.resolve(companiesPage([{ id: second, name: 'Second Page Co', flags: [] }]));
        return Promise.resolve(companiesPage([{ id: FAKE_ORG.company, name: 'CompanyApp', flags: [] }], { next_cursor: FAKE_ORG.company }));
      },
    };
    await signIn(api);
    await screen.findByText('CompanyApp');
    fireEvent.click(screen.getByRole('button', { name: 'Показать ещё' }));
    expect(await screen.findByText('Second Page Co')).toBeTruthy();
    expect(screen.getByText('CompanyApp')).toBeTruthy();
    expect(cursors).toEqual([null, FAKE_ORG.company]);
    expect(screen.queryByRole('button', { name: 'Показать ещё' })).toBeNull();
  });

  it('a server that repeats a cursor already asked with: that page is refused as unreadable, "more" does not loop', async () => {
    const calls: (string | null | undefined)[] = [];
    const api: AdminApi = {
      ...createFakeAdminApi(),
      companies: (_request, query) => {
        calls.push(query.cursor);
        return Promise.resolve(
          companiesPage([{ id: query.cursor === null ? FAKE_ORG.company : FAKE_ORG.kinetic, name: query.cursor === null ? 'First' : 'Again', flags: [] }], {
            next_cursor: FAKE_ORG.company,
          }),
        );
      },
    };
    await signIn(api);
    await screen.findByText('First');
    fireEvent.click(screen.getByRole('button', { name: 'Показать ещё' }));
    expect(await screen.findByText('Ответ сервера не удалось прочитать. Данные не показаны.')).toBeTruthy();
    expect(screen.queryByText('Again')).toBeNull();
    expect(screen.getByText('First')).toBeTruthy();
    expect(calls).toEqual([null, FAKE_ORG.company]);
  });

  it('a company asking for its deletion is tagged', async () => {
    const [first] = (FAKE_COMPANIES as { companies: object[] }).companies;
    await signIn(createFakeAdminApi({ companies: companiesPage([{ ...first, deleting: true }]) }));
    const row = (await screen.findByText('CompanyApp')).closest('tr');
    expect(row?.textContent).toContain('удаляется');
  });

  it('a company without a flags field is marked as unreadable, not clean', async () => {
    await signIn(createFakeAdminApi({ companies: companiesPage([{ id: FAKE_ORG.romashka, name: 'Alpha', state: 'active' }]) }));
    const row = (await screen.findByText('Alpha')).closest('tr');
    expect(row?.textContent).toContain('подозрение: сигналы не прочитаны');
  });

  it('never shows details of checks that an answer happens to carry', async () => {
    const [first] = (FAKE_COMPANIES as { companies: object[] }).companies;
    await signIn(createFakeAdminApi({ companies: companiesPage([{ ...first, checkList: [{ url: 'https://leak.example/health' }] }]) }));
    await screen.findByText('CompanyApp');
    expect(document.body.textContent).not.toContain('leak.example');
  });
});

describe('health of Dozor (Q4)', () => {
  it('shows each part; a problem is marked, the unknown is honest; parts the API cannot see are listed apart', async () => {
    await signIn(createFakeAdminApi());
    openHealth();
    expect(await screen.findByRole('heading', { name: 'Состояние сервера Dozor' })).toBeTruthy();
    const agents = (await screen.findByText('Агенты')).closest('section');
    expect(agents?.textContent).toContain('Перебои');
    expect(agents?.textContent).toContain('есть агенты не на связи');
    const backups = screen.getByText('Бэкапы').closest('section');
    expect(backups?.textContent).toContain('Нет данных');
    expect(backups?.textContent).toContain('не ответил вовремя');
    expect(within(backups as HTMLElement).getByRole('img', { name: 'Нет данных' })).toBeTruthy();
    expect(screen.getByText('Очередь: notify')).toBeTruthy();
    expect(screen.queryByText('Все части сообщают, что работают.')).toBeNull();
    expect(screen.getByText('О некоторых частях нет данных')).toBeTruthy();
    const unseen = screen.getByRole('heading', { name: 'Не видно из API' }).closest('section');
    expect(unseen?.textContent).toContain('RabbitMQ');
    expect(unseen?.textContent).toContain('Диск');
    expect(unseen?.querySelector('[role="img"]')).toBeNull();
  });

  it('nothing reporting is NOT all well', async () => {
    await signIn(createFakeAdminApi({ health: healthOf([]) }));
    openHealth();
    expect(await screen.findByRole('heading', { name: 'Ни одна часть не сообщает о себе' })).toBeTruthy();
    expect(screen.queryByText('Все части сообщают, что работают.')).toBeNull();
  });

  it('all parts ok: one quiet line, no banner', async () => {
    await signIn(createFakeAdminApi({ health: healthOf([{ name: 'api', state: 'ok' }, { name: 'postgres', state: 'ok' }]) }));
    openHealth();
    expect(await screen.findByText('Все части сообщают, что работают.')).toBeTruthy();
    expect(screen.getAllByRole('img', { name: 'Работает' })).toHaveLength(2);
  });

  it('all seen parts ok with unseen ones: the quiet line says "of what the API sees"', async () => {
    await signIn(createFakeAdminApi({ health: healthOf([{ name: 'api', state: 'ok' }], 'ok', ['redis']) }));
    openHealth();
    expect(await screen.findByText('Все части, которые видит API, работают.')).toBeTruthy();
    expect(screen.queryByText('Все части сообщают, что работают.')).toBeNull();
  });

  it('a part that is down raises the problem banner even if the answer says ok', async () => {
    await signIn(createFakeAdminApi({ health: healthOf([{ name: 'postgres', state: 'down', code: 'probe_failed' }]) }));
    openHealth();
    expect(await screen.findByText('Есть части, которые не работают')).toBeTruthy();
    expect(screen.getByRole('img', { name: 'Не работает' })).toBeTruthy();
    expect(screen.queryByText('Все части сообщают, что работают.')).toBeNull();
  });

  it('a new part name or code is shown as it is, not blank', async () => {
    await signIn(createFakeAdminApi({ health: healthOf([{ name: 'disk_space', state: 'degraded', code: 'nearly_full' }], 'degraded') }));
    openHealth();
    expect(await screen.findByText('disk_space')).toBeTruthy();
    expect(screen.getByText('nearly_full')).toBeTruthy();
  });

  it('an error shows a retry; an earlier answer stays under it after a failed refresh', async () => {
    let attempt = 0;
    const api = createFakeAdminApi({ health: healthOf([{ name: 'api', state: 'ok' }]) });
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
    await signIn(createFakeAdminApi({ health: healthOf([{ name: 'api', state: 'ok' }, { name: 'backups', state: 'unknown', code: 'timeout' }]) }));
    openHealth();
    const unknown = (await screen.findByText('Бэкапы')).closest('section');
    expect(unknown?.className).toContain('dz-card-problem');
    expect(screen.getByText('API').closest('section')?.className).not.toContain('dz-card-problem');
  });

  it('an invalid answer shows the error and no green', async () => {
    await signIn(createFakeAdminApi({ health: { state: 'ok', components: [{ name: 'api', state: 'ok' }] } }));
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
      await screen.findByText('CompanyApp');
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
    await screen.findByText('CompanyApp');
    fireEvent.click(screen.getByRole('button', { name: 'Язык: en' }));
    expect(screen.getByRole('heading', { name: 'Companies' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Language: ru' }));
    expect(screen.getByRole('heading', { name: 'Компании' })).toBeTruthy();
  });
});
