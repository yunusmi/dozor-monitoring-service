import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../app/public';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { AuditView, actorOf, diffText, sourceLabel } from './AuditPage';
import { ENV_STAGING, SAMPLE_ENTRIES, U_ALEX, createFakeAuditSource, type FakeAudit } from './fake';
import { mount, type Who } from './harness.test-utils';
import { csvHref, filterQuery, DEFAULT_FILTERS } from './source';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  expect(takeUnexpectedErrors()).toEqual([]);
});
beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  document.documentElement.removeAttribute('data-theme');
});

const ADMIN: Who = { role: 'admin' };
const click = (el: HTMLElement) => { fireEvent.click(el); };

async function page(source: FakeAudit, who: Who = ADMIN) {
  const app = await mount(<AuditView source={source} />, who);
  if (who.role === 'admin' || who.role === 'owner') await screen.findByRole('heading', { level: 1, name: who.locale === 'en' ? 'Audit log' : 'Журнал действий' });
  return app;
}
function rowOf(text: string): HTMLElement {
  const row = screen.getByText(text).closest('tr');
  if (row === null) throw new Error(`no row for ${text}`);
  return row;
}

describe('X3 audit log', () => {
  it('lists entries with when, who, what and a source column', async () => {
    await page(createFakeAuditSource());
    const table = await screen.findByRole('table', { name: 'Журнал действий' });
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Когда', 'Кто', 'Что', 'Источник']);
    expect(within(rowOf('Добавлен эндпоинт gateway')).getByText('веб')).toBeTruthy();
    expect(within(rowOf('Подтверждён инцидент INC-147')).getByText('push')).toBeTruthy();
    expect(within(rowOf('Обмен сменой')).getByText('Telegram')).toBeTruthy();
    expect(within(rowOf('Создано 3 проверки')).getByText('API')).toBeTruthy();
    expect(within(rowOf('Инцидент закрыт автоматически')).getByText('система')).toBeTruthy();
    expect(screen.getByText('Записи хранятся 365 дней.')).toBeTruthy();
  });

  it('names a deleted user with a pseudonym, and never before the members are known', async () => {
    await page(createFakeAuditSource());
    await screen.findByText('Обмен сменой');
    expect(within(rowOf('Обмен сменой')).getByText('удалённый пользователь #00000000')).toBeTruthy();
    expect(within(rowOf('Добавлен эндпоинт gateway')).getByText('Вы')).toBeTruthy();
  });

  it('says "member #id" while the member list is unknown instead of calling anybody deleted', async () => {
    await page(createFakeAuditSource({ fail: (c) => (c === 'members' ? new ApiError({ code: 'internal', status: 500, message: 'x' }) : null) }));
    await screen.findByText('Обмен сменой');
    expect(screen.queryByText(/удалённый пользователь/)).toBeNull();
    expect(within(rowOf('Обмен сменой')).getByText('участник #00000000')).toBeTruthy();
  });

  it('puts the filters into the query, and a hostile object text stays text', async () => {
    const source = createFakeAuditSource();
    await page(source);
    await screen.findByText('Обмен сменой');
    fireEvent.change(screen.getByLabelText('Объект'), { target: { value: '<img src=x onerror=alert(1)>&env=evil' } });
    fireEvent.change(screen.getByLabelText('Окружение'), { target: { value: ENV_STAGING } });
    click(screen.getByRole('button', { name: 'Применить' }));
    await waitFor(() => { expect(source.calls.at(-1)?.filters.object).toBe('<img src=x onerror=alert(1)>&env=evil'); });
    expect(source.calls.at(-1)?.filters.env).toBe(ENV_STAGING);
    expect(document.querySelector('img[src="x"]')).toBeNull();
    expect(await screen.findByText('Записей нет')).toBeTruthy();
    const href = csvHref('org', source.calls.at(-1)!.filters, 0);
    expect(href).toContain('format=csv');
    expect(new URL(href, 'http://x').searchParams.get('object')).toBe('<img src=x onerror=alert(1)>&env=evil');
    expect(new URL(href, 'http://x').searchParams.get('env')).toBe(ENV_STAGING);
  });

  it('filters by actor and period', async () => {
    const source = createFakeAuditSource();
    await page(source);
    await screen.findByText('Обмен сменой');
    await screen.findByRole('option', { name: 'Алексей Кузнецов' });
    fireEvent.change(screen.getByLabelText('Кто'), { target: { value: U_ALEX } });
    click(screen.getByRole('button', { name: 'Применить' }));
    expect(await screen.findByText('Изменены пороги диска')).toBeTruthy();
    await waitFor(() => { expect(screen.queryByText('Добавлен эндпоинт gateway')).toBeNull(); });
    fireEvent.change(screen.getByLabelText('Период'), { target: { value: '365' } });
    click(screen.getByRole('button', { name: 'Применить' }));
    await waitFor(() => { expect(source.calls.at(-1)?.filters.days).toBe(365); });
  });

  it('pages with "Показать ещё"', async () => {
    const source = createFakeAuditSource({ pageSize: 4 });
    await page(source);
    await screen.findByText('Создано 3 проверки');
    expect(screen.queryByText('Инцидент закрыт автоматически')).toBeNull();
    click(screen.getByRole('button', { name: 'Показать ещё' }));
    expect(await screen.findByText('Инцидент закрыт автоматически')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Показать ещё' })).toBeNull();
  });

  it('shows the empty state, and an error with a retry', async () => {
    await page(createFakeAuditSource({ entries: [] }));
    expect(await screen.findByText('Записей нет')).toBeTruthy();
    cleanup();
    let fail = true;
    const source = createFakeAuditSource({ fail: (c) => (fail && c === 'list' ? new ApiError({ code: 'internal', status: 500, message: 'x' }) : null) });
    await page(source);
    expect(await screen.findByText('Не удалось загрузить журнал')).toBeTruthy();
    fail = false;
    click(screen.getByRole('button', { name: 'Повторить' }));
    expect(await screen.findByText('Обмен сменой')).toBeTruthy();
  });

  it('speaks English', async () => {
    await page(createFakeAuditSource(), { role: 'owner', locale: 'en' });
    expect(await screen.findByText('Entries are kept for 365 days.')).toBeTruthy();
    expect(within(await screen.findByRole('table', { name: 'Audit log' })).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['When', 'Who', 'What', 'Source']);
    expect(screen.getByText('deleted user #00000000')).toBeTruthy();
  });

  it.each([
    ['engineer', true],
    ['viewer', true],
    ['superuser', false],
  ])('shows nothing and asks nothing of %s (limited: %s)', async (role, limited) => {
    const source = createFakeAuditSource();
    await page(source, { role, unrestrictedScope: !limited });
    expect(screen.queryByRole('table')).toBeNull();
    expect(source.calls).toEqual([]);
  });

  it('gives a limited admin nothing', async () => {
    const source = createFakeAuditSource();
    await page(source, { role: 'admin', unrestrictedScope: false }).catch(() => undefined);
    expect(screen.queryByRole('table')).toBeNull();
    expect(source.calls).toEqual([]);
  });
});

describe('helpers', () => {
  it('shows an unknown source as plain shortened text', () => {
    const t = ((k: string) => k) as never;
    expect(sourceLabel(t, 'web')).toBe('sourceWeb');
    expect(sourceLabel(t, '<b>x</b>'.repeat(10)).length).toBe(32);
    expect(diffText({ a: 'x'.repeat(500) }).length).toBe(161);
    expect(diffText(null)).toBe('');
  });
  it('builds the query from the filters only', () => {
    const q = filterQuery({ ...DEFAULT_FILTERS, actor: 'a', object: ' o ', env: 'e' }, Date.parse('2026-12-03T00:00:00Z'));
    expect(q).toEqual({ from: '2026-11-26T00:00:00.000Z', actor: 'a', object: 'o', env: 'e' });
  });
  it('actorOf gives a token and the system their own names', () => {
    const t = ((k: string, v?: { id?: string }) => `${k}:${v?.id ?? ''}`) as never;
    const base = SAMPLE_ENTRIES[0]!;
    expect(actorOf(t, { ...base, actor_type: 'system', actor_id: null }, null).label).toBe('actorSystem:');
    expect(actorOf(t, { ...base, actor_type: 'token', actor_id: '12345678-aaaa' }, null).label).toBe('actorToken:12345678');
  });
});
