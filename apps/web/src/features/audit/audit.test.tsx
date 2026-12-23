import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../app/public';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { AuditView, actionLabel, actorOf, diffText, objectLabel, sourceLabel } from './AuditPage';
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
    expect(within(rowOf('Создание: проверка')).getByText('веб')).toBeTruthy();
    expect(within(rowOf('Подтверждение: инцидент')).getByText('push')).toBeTruthy();
    expect(within(rowOf('Изменение: расписание дежурств')).getByText('Telegram')).toBeTruthy();
    expect(within(rowOf('Создание: сервис')).getByText('API')).toBeTruthy();
    expect(within(rowOf('Закрытие: инцидент')).getByText('система')).toBeTruthy();
    expect(screen.getByText('Записи хранятся 365 дней.')).toBeTruthy();
  });

  it('calls an actor missing from the member list a former member, never a deleted user', async () => {
    await page(createFakeAuditSource());
    await screen.findByText('Изменение: расписание дежурств');
    expect(within(rowOf('Изменение: расписание дежурств')).getByText('бывший участник #00000000')).toBeTruthy();
    expect(within(rowOf('Создание: проверка')).getByText('Вы')).toBeTruthy();
  });

  it('says "member #id" while the member list is unknown instead of calling anybody deleted', async () => {
    await page(createFakeAuditSource({ fail: (c) => (c === 'members' ? new ApiError({ code: 'internal', status: 500, message: 'x' }) : null) }));
    await screen.findByText('Изменение: расписание дежурств');
    expect(screen.queryByText(/удалённый пользователь|бывший участник/)).toBeNull();
    expect(within(rowOf('Изменение: расписание дежурств')).getByText('участник #00000000')).toBeTruthy();
  });

  it('puts the filters into the query, and a hostile object text stays text', async () => {
    const source = createFakeAuditSource();
    await page(source);
    await screen.findByText('Изменение: расписание дежурств');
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
    await screen.findByText('Изменение: расписание дежурств');
    await screen.findByRole('option', { name: 'Алексей Кузнецов' });
    fireEvent.change(screen.getByLabelText('Кто'), { target: { value: U_ALEX } });
    click(screen.getByRole('button', { name: 'Применить' }));
    expect(await screen.findByText('Изменение: правило алертов')).toBeTruthy();
    await waitFor(() => { expect(screen.queryByText('Создание: проверка')).toBeNull(); });
    fireEvent.change(screen.getByLabelText('Период'), { target: { value: '365' } });
    click(screen.getByRole('button', { name: 'Применить' }));
    await waitFor(() => { expect(source.calls.at(-1)?.filters.days).toBe(365); });
  });

  it('pages with "Показать ещё"', async () => {
    const source = createFakeAuditSource({ pageSize: 4 });
    await page(source);
    await screen.findByText('Создание: сервис');
    expect(screen.queryByText('Закрытие: инцидент')).toBeNull();
    click(screen.getByRole('button', { name: 'Показать ещё' }));
    expect(await screen.findByText('Закрытие: инцидент')).toBeTruthy();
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
    expect(await screen.findByText('Изменение: расписание дежурств')).toBeTruthy();
  });

  it('speaks English', async () => {
    await page(createFakeAuditSource(), { role: 'owner', locale: 'en' });
    expect(await screen.findByText('Entries are kept for 365 days.')).toBeTruthy();
    expect(within(await screen.findByRole('table', { name: 'Audit log' })).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['When', 'Who', 'What', 'Source']);
    expect(screen.getByText('former member #00000000')).toBeTruthy();
  });

  it.each([
    ['ru', ['Очистка: закрытие инцидента', 'Очистка: данные архивного окружения', 'Ротация ключа: перешифрование', 'Агент: связь по трафику'], ['токен heartbeat C1', 'зависимость сервисов S1/S2']],
    ['en', ['Cleanup: incident closed', 'Cleanup: archived environment data', 'Key rotation: re-encryption', 'Agent: traffic dependency'], ['heartbeat token C1', 'service dependency S1/S2']],
  ] as const)('names the actions of the system jobs and the agent, and their objects (%s)', async (locale, actions, objects) => {
    const system = { actor_type: 'system', actor_id: null, source: 'system' } as const;
    const base = SAMPLE_ENTRIES[0]!;
    const entries = [
      { ...base, ...system, id: 'a1', action: 'janitor.incident_close', object_type: 'incident', object_id: null },
      { ...base, ...system, id: 'a2', action: 'janitor.archived_env_purge', object_type: 'environment', object_id: null },
      { ...base, ...system, id: 'a3', action: 'system.rekey', object_type: 'heartbeat_token', object_id: 'C1' },
      { ...base, ...system, id: 'a4', action: 'agents.trafficDep', object_type: 'service_dep', object_id: 'S1/S2' },
    ];
    await page(createFakeAuditSource({ entries }), { role: 'owner', locale });
    for (const label of actions) expect(await screen.findByText(label)).toBeTruthy();
    for (const label of objects) expect(screen.getByText(label)).toBeTruthy();
    expect(screen.queryByText(/janitor\.|system\.rekey|agents\.trafficDep|heartbeat_token|service_dep/)).toBeNull();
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
  it('maps known server codes and falls back to the raw code', () => {
    const t = ((k: string, v?: { verb?: string; object?: string }) => (k === 'actionOf' ? `${v?.verb}|${v?.object}` : k)) as never;
    expect(actionLabel(t, 'service.update')).toBe('verbUpdate|objService');
    expect(actionLabel(t, 'service.teleport')).toBe('service.teleport');
    expect(actionLabel(t, 'Свободный текст')).toBe('Свободный текст');
    expect(objectLabel(t, 'alert_rule')).toBe('objAlertrule');
    expect(objectLabel(t, 'weird_thing')).toBe('weird_thing');
    // whole codes of the system jobs and the agent; a near miss or another case stays raw
    expect(actionLabel(t, 'janitor.incident_close')).toBe('actJanitorIncidentClose');
    expect(actionLabel(t, 'system.rekey')).toBe('actSystemRekey');
    expect(actionLabel(t, 'agents.trafficdep')).toBe('agents.trafficdep');
    expect(actionLabel(t, 'janitor.incident_close.x')).toBe('janitor.incident_close.x');
    expect(actionLabel(t, 'toString')).toBe('toString');
    expect(objectLabel(t, 'heartbeat_token')).toBe('objHeartbeattoken');
    expect(objectLabel(t, '__proto__')).toBe('__proto__');
  });
  it('never derives a pseudonym from the id of the entry; a token without an id has a plain label', () => {
    const t = ((k: string, v?: { id?: string }) => `${k}:${v?.id ?? ''}`) as never;
    const base = SAMPLE_ENTRIES[0]!;
    const deleted = actorOf(t, { ...base, actor_type: 'user', actor_id: null }, new Map());
    expect(deleted.label).toBe('actorDeleted:');
    expect(deleted.label).not.toContain(base.id.slice(0, 8));
    expect(actorOf(t, { ...base, actor_type: 'token', actor_id: null }, null).label).toBe('actorTokenPlain:');
  });
  it('actorOf gives a token and the system their own names', () => {
    const t = ((k: string, v?: { id?: string }) => `${k}:${v?.id ?? ''}`) as never;
    const base = SAMPLE_ENTRIES[0]!;
    expect(actorOf(t, { ...base, actor_type: 'system', actor_id: null }, null).label).toBe('actorSystem:');
    expect(actorOf(t, { ...base, actor_type: 'token', actor_id: '12345678-aaaa' }, null).label).toBe('actorToken:12345678');
  });
});
