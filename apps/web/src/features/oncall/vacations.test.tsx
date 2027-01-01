import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../app/public';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { MAX_CALENDAR_VACATIONS } from './contract';
import { createFakeOnCallSource, SAMPLE_PEOPLE, SAMPLE_SCHEDULES } from './fake';
import { renderOnCall, renderOnCallHttp, type Member } from './harness.test-utils';
import { calendarList } from './source';
import { calendarFailure, fullDays } from './VacationCalendar';

const DAY = 86_400_000;
const now = () => Date.parse('2026-12-03T08:00:00Z');
const open = async (member: Member = { role: 'owner' }, seed?: (source: ReturnType<typeof createFakeOnCallSource>) => Promise<unknown>) => {
  const source = createFakeOnCallSource(SAMPLE_SCHEDULES, SAMPLE_PEOPLE, { now });
  await seed?.(source);
  await renderOnCall(source, member, now);
  fireEvent.click(await screen.findByRole('button', { name: member.locale === 'en' ? 'Vacations' : 'Отпуска' }));
  if (seed === undefined) await screen.findByText(member.locale === 'en' ? 'No vacations this month.' : 'В этом месяце отпусков нет.');
  else await within(screen.getByRole('dialog')).findByRole('list');
  return source;
};
const dialog = () => screen.getByRole('dialog');
const click = async (name: string) => {
  fireEvent.click(await within(dialog()).findByRole('button', { name }));
};
const pick = (value: string) => {
  fireEvent.change(within(dialog()).getByRole('combobox'), { target: { value } });
};
const api = (status: number, code: ConstructorParameters<typeof ApiError>[0]['code']) => new ApiError({ code, status, message: code });

beforeEach(() => { localStorage.clear(); });
afterEach(() => {
  cleanup();
  expect(takeUnexpectedErrors()).toEqual([]);
});

describe('company vacation calendar', () => {
  it.each([['2026-03-08', 23], ['2026-11-01', 25]] as const)('uses the entire local day %s', (date, hours) => {
    const range = fullDays(date, date, 'America/New_York');
    if (!range) throw new Error('range');
    expect(range.endsAt - range.startsAt).toBe(hours * 3_600_000);
  });
  it('rejects invalid, reversed and excessively long periods', () => {
    expect(fullDays('2026-02-29', '2026-03-01', 'UTC')).toBeNull();
    expect(fullDays('2026-01-02', '2026-01-01', 'UTC')).toBeNull();
    expect(fullDays('2024-01-01', '2026-12-31', 'UTC')).toBeNull();
  });
  it('creates, changes and deletes a vacation only after confirmation', async () => {
    const source = await open({ role: 'engineer' });
    const add = vi.spyOn(source, 'addVacation');
    await click('Добавить отпуск');
    await click('Сохранить отпуск');
    expect(add).not.toHaveBeenCalled();
    pick('u-anna');
    await click('Сохранить отпуск');
    await screen.findByText('Отпуск сохранён.');
    expect(add).toHaveBeenCalledWith({ userId: 'u-anna', startsAt: Date.parse('2026-12-02T21:00:00Z'), endsAt: Date.parse('2026-12-03T21:00:00Z') }, expect.any(String));
    await click('Изменить отпуск');
    fireEvent.change(screen.getByLabelText(/Последний день включительно/), { target: { value: '2026-12-05' } });
    await click('Сохранить отпуск');
    await screen.findByText('Отпуск сохранён.');
    expect((await source.calendar(0, Date.UTC(2027, 0), new AbortController().signal))[0]?.endsAt).toBe(Date.parse('2026-12-05T21:00:00Z'));
    await click('Удалить отпуск');
    await click('К списку');
    expect(source.calls).not.toContain('removeVacation');
    await click('Удалить отпуск');
    await click('Удалить отпуск');
    await screen.findByText('Отпуск удалён.');
    expect(source.calls.filter((c) => c === 'removeVacation')).toHaveLength(1);
    await screen.findByText('В этом месяце отпусков нет.');
  });
  it.each([{ role: 'viewer' }, { role: 'engineer', unrestrictedScope: false }])('keeps the calendar read-only with %j', async (member) => {
    await open({ ...member, locale: 'en' });
    expect(screen.queryByRole('button', { name: 'Add vacation' })).toBeNull();
    await click('Next month');
    expect(await screen.findByText(/January 2027/i)).toBeTruthy();
    await click('Previous month');
    expect(await screen.findByText(/December 2026/i)).toBeTruthy();
  });
  it('keeps the status region mounted through the form and the list, so the result is announced', async () => {
    await open();
    const region = within(dialog()).getByRole('status');
    expect(region.textContent).toBe('');
    await click('Добавить отпуск');
    expect(within(dialog()).getByRole('status')).toBe(region);
    pick('u-anna');
    await click('Сохранить отпуск');
    await waitFor(() => expect(region.textContent).toBe('Отпуск сохранён.'));
    expect(region.isConnected).toBe(true);
  });

  describe('a refused save', () => {
    it('shows the overlap reason when the server refuses a new vacation with 409 conflict', async () => {
      const source = await open();
      vi.spyOn(source, 'addVacation').mockRejectedValue(api(409, 'conflict'));
      await click('Добавить отпуск');
      pick('u-anna');
      await click('Сохранить отпуск');
      expect(await screen.findByText(/Период пересекается/)).toBeTruthy();
      expect(screen.queryByText('Отпуск сохранён.')).toBeNull();
    });

    it('404: the vacation or the employee is gone; the form says so and stays open', async () => {
      const source = await open({ role: 'owner' }, (s) => s.addVacation({ userId: 'u-anna', startsAt: Date.parse('2026-12-09T21:00:00Z'), endsAt: Date.parse('2026-12-10T21:00:00Z') }, 'seed'));
      vi.spyOn(source, 'updateVacation').mockRejectedValue(api(404, 'not_found'));
      await click('Изменить отпуск');
      fireEvent.change(screen.getByLabelText(/Последний день включительно/), { target: { value: '2026-12-12' } });
      await click('Сохранить отпуск');
      expect((await within(dialog()).findByRole('alert')).textContent).toMatch(/больше не доступны/);
      expect(within(dialog()).getByRole('button', { name: 'Сохранить отпуск' })).toBeTruthy();
      expect(screen.queryByText('Отпуск сохранён.')).toBeNull();
    });

    it('unknown outcome (503): asks to check the calendar, never says "overlap", the retry keeps the key', async () => {
      const source = await open();
      const add = vi.spyOn(source, 'addVacation').mockRejectedValueOnce(api(503, 'unavailable'));
      await click('Добавить отпуск');
      pick('u-anna');
      await click('Сохранить отпуск');
      expect((await within(dialog()).findByRole('alert')).textContent).toMatch(/Не удалось подтвердить изменение/);
      expect(screen.queryByText(/Период пересекается/)).toBeNull();
      await click('Сохранить отпуск');
      await screen.findByText('Отпуск сохранён.');
      expect(add).toHaveBeenCalledTimes(2);
      expect(add.mock.calls[1]?.[1]).toBe(add.mock.calls[0]?.[1]);
    });

    it.each([
      ['idempotency_in_progress', true],
      ['idempotency_conflict', false],
    ] as const)('409 %s is not an overlap: the retry-style message; the key is kept: %s', async (code, kept) => {
      const source = await open();
      const add = vi.spyOn(source, 'addVacation').mockRejectedValueOnce(api(409, code));
      await click('Добавить отпуск');
      pick('u-anna');
      await click('Сохранить отпуск');
      expect((await within(dialog()).findByRole('alert')).textContent).toMatch(/Не удалось подтвердить изменение/);
      expect(screen.queryByText(/Период пересекается/)).toBeNull();
      await click('Сохранить отпуск');
      await screen.findByText('Отпуск сохранён.');
      expect(add.mock.calls[1]?.[1] === add.mock.calls[0]?.[1]).toBe(kept);
    });

    it('maps every refusal to its message', () => {
      expect(calendarFailure(api(409, 'conflict'))).toBe('calendarOverlap');
      expect(calendarFailure(api(409, 'invalid_state'))).toBe('calendarOverlap');
      expect(calendarFailure(api(409, 'idempotency_in_progress'))).toBe('calendarRefresh');
      expect(calendarFailure(api(409, 'idempotency_conflict'))).toBe('calendarRefresh');
      expect(calendarFailure(api(404, 'not_found'))).toBe('calendarGone');
      expect(calendarFailure(api(503, 'unavailable'))).toBe('calendarRefresh');
      expect(calendarFailure(api(408, 'unavailable'))).toBe('calendarRefresh');
      expect(calendarFailure(api(403, 'forbidden'))).toBe('failForbidden');
      expect(calendarFailure(api(400, 'validation_failed'))).toBe('failValidation');
      expect(calendarFailure(new Error('x'))).toBe('failGeneric');
    });
  });
});

// ---- the real page on the real HTTP source -------------------------------------------------------------------------------------------

const ID = {
  schedule: '0a000000-0000-4000-8000-000000000001',
  layer: '0a000000-0000-4000-8000-000000000002',
  anna: '0a000000-0000-4000-8000-0000000000a1',
  you: '0a000000-0000-4000-8000-0000000000a2',
};
const ZONE_OFFSET = '+03:00'; // Europe/Moscow, no DST
const midnight = (date: string) => new Date(Date.parse(`${date}T00:00:00${ZONE_OFFSET}`)).toISOString();
const nextDate = (date: string, days = 1) => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);
interface Seen { method: string; path: string; query: URLSearchParams; body: unknown; key: string | null }
interface Row { id: string; user_id: string; starts_at: string; ends_at: string }

/**
 * A tiny API of one schedule plus the company calendar of T-263: GET /vacations (the rows that touch the range), POST (idempotent by
 * key, as the real one: a key seen before answers its stored row again), PATCH /vacations/{id} and DELETE /vacations/{id} -> 204.
 * `post(n)` decides the n-th POST that is not a replay; `list` replaces the answer of GET /vacations.
 */
function server(opts: { post?: (n: number) => number; list?: () => unknown } = {}) {
  const seen: Seen[] = [];
  let rows: Row[] = [];
  let posts = 0;
  const byKey = new Map<string, Row>();
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const fail = (status: number, code: string) => Promise.resolve(json(status, { error: { code, message: code } }));
  const stored = () => ({
    id: ID.schedule, name: 'Backend', team: null, timezone: 'Europe/Moscow', anchor_date: '2026-11-27', handoff_dow: 5, handoff_time: '10:00',
    layers: [{ id: ID.layer, kind: 'primary', rotation_days: 7, members: [ID.anna, ID.you], offset_days: 0, restrictions: null, restriction_list: [] }],
  });
  const fetchFn: typeof fetch = (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://dozor.test');
    const method = init?.method ?? 'GET';
    const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    const key = new Headers(init?.headers).get('Idempotency-Key');
    seen.push({ method, path: url.pathname, query: url.searchParams, body, key });
    const p = url.pathname;
    if (p === '/api/v1/schedules') return Promise.resolve(json(200, [stored()]));
    if (/^\/api\/v1\/orgs\/[^/]+\/members$/.test(p)) {
      return Promise.resolve(json(200, [[ID.anna, 'Аня Ковалёва'], [ID.you, 'Вы']].map(([user_id, name]) => ({ user_id, email: `${String(name).length}@example.com`, name, role: 'engineer', env_scope: null, teams: [] }))));
    }
    if (p.endsWith('/timeline')) return Promise.resolve(json(200, { layers: [{ layer_id: ID.layer, kind: 'primary', segments: [{ user_id: ID.anna, starts_at: url.searchParams.get('from'), ends_at: url.searchParams.get('to'), source: 'layer' }] }], warnings: [] }));
    if (p.startsWith('/api/v1/schedules/') && (p.endsWith('/vacations') || p.endsWith('/overrides'))) return Promise.resolve(json(200, []));
    if (p === '/api/v1/vacations' && method === 'GET') {
      if (opts.list) return Promise.resolve(json(200, opts.list()));
      const from = Date.parse(url.searchParams.get('from') ?? '');
      const to = Date.parse(url.searchParams.get('to') ?? '');
      return Promise.resolve(json(200, rows.filter((r) => Date.parse(r.starts_at) < to && Date.parse(r.ends_at) > from)));
    }
    if (p === '/api/v1/vacations' && method === 'POST') {
      const replay = byKey.get(key ?? '');
      if (replay !== undefined) return Promise.resolve(json(201, replay));
      posts += 1;
      const status = opts.post?.(posts) ?? 201;
      if (status !== 201) return fail(status, status === 503 ? 'unavailable' : 'conflict');
      const row = { id: `0c000000-0000-4000-8000-00000000000${String(posts)}`, ...(body as Omit<Row, 'id'>) };
      rows = [...rows, row];
      byKey.set(key ?? '', row);
      return Promise.resolve(json(201, row));
    }
    const one = /^\/api\/v1\/vacations\/([^/]+)$/.exec(p);
    const target = rows.find((r) => r.id === one?.[1]);
    if (one && target === undefined) return fail(404, 'not_found');
    if (one && method === 'PATCH') {
      const row = { id: target?.id ?? '', ...(body as Omit<Row, 'id'>) };
      rows = rows.map((r) => (r.id === row.id ? row : r));
      return Promise.resolve(json(200, row));
    }
    if (one && method === 'DELETE') {
      rows = rows.filter((r) => r.id !== target?.id);
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    return fail(404, 'not_found');
  };
  return { fetchFn, seen, rows: () => rows };
}

async function openHttp(opts: Parameters<typeof server>[0] = {}, ready: RegExp | string = 'В этом месяце отпусков нет.') {
  const s = server(opts);
  await renderOnCallHttp(s.fetchFn, { role: 'owner' });
  await screen.findByRole('list', { name: 'Итог' });
  fireEvent.click(screen.getByRole('button', { name: 'Отпуска' }));
  await within(dialog()).findByText(ready);
  return s;
}
const writes = (s: ReturnType<typeof server>, method: string) => s.seen.filter((c) => c.method === method && c.path.startsWith('/api/v1/vacations'));
const value = (label: RegExp) => screen.getByLabelText<HTMLInputElement>(label).value;

describe('HTTP: the real source', () => {
  it('GET /vacations?from&to of the shown month, POST with an Idempotency-Key, PATCH /vacations/{id}, DELETE /vacations/{id} -> 204', async () => {
    const s = await openHttp();
    const reads = s.seen.filter((c) => c.method === 'GET' && c.path === '/api/v1/vacations');
    await click('Добавить отпуск');
    const first = value(/Первый день/);
    const month = `${first.slice(0, 7)}-01`;
    const [y, m] = month.split('-').map(Number) as [number, number];
    const nextMonth = `${String(m === 12 ? y + 1 : y)}-${String(m === 12 ? 1 : m + 1).padStart(2, '0')}-01`;
    expect(reads.at(0)?.query.get('from')).toBe(midnight(month));
    expect(reads.at(0)?.query.get('to')).toBe(midnight(nextMonth));

    pick(ID.anna);
    await click('Сохранить отпуск');
    await screen.findByText('Отпуск сохранён.');
    const [post] = writes(s, 'POST');
    expect(post?.path).toBe('/api/v1/vacations');
    expect(post?.key).toMatch(/^[0-9a-f-]{36}$/i);
    expect(post?.body).toEqual({ user_id: ID.anna, starts_at: midnight(first), ends_at: midnight(nextDate(first)) });
    expect(Object.keys(post?.body as object).sort()).toEqual(['ends_at', 'starts_at', 'user_id']);
    const id = s.rows()[0]?.id ?? '';
    await within(dialog()).findByText('Аня Ковалёва');

    await click('Изменить отпуск');
    const last = nextDate(first, 2);
    fireEvent.change(screen.getByLabelText(/Последний день включительно/), { target: { value: last } });
    await click('Сохранить отпуск');
    await screen.findByText('Отпуск сохранён.');
    expect(writes(s, 'PATCH').map((c) => ({ path: c.path, body: c.body, key: c.key }))).toEqual([
      { path: `/api/v1/vacations/${id}`, body: { user_id: ID.anna, starts_at: midnight(first), ends_at: midnight(nextDate(last)) }, key: null },
    ]);

    await click('Удалить отпуск');
    await click('Удалить отпуск');
    await screen.findByText('Отпуск удалён.');
    expect(writes(s, 'DELETE').map((c) => ({ path: c.path, body: c.body }))).toEqual([{ path: `/api/v1/vacations/${id}`, body: undefined }]);
    await within(dialog()).findByText('В этом месяце отпусков нет.');
    expect(writes(s, 'POST')).toHaveLength(1);
  });

  it('an unknown outcome (503) keeps the key through "back to list" and "add" for the same input', async () => {
    const s = await openHttp({ post: (n) => (n === 1 ? 503 : 201) });
    await click('Добавить отпуск');
    pick(ID.anna);
    await click('Сохранить отпуск');
    expect((await within(dialog()).findByRole('alert')).textContent).toMatch(/Не удалось подтвердить изменение/);
    await click('К списку');
    await click('Добавить отпуск');
    pick(ID.anna);
    await click('Сохранить отпуск');
    await screen.findByText('Отпуск сохранён.');
    const posts = writes(s, 'POST');
    expect(posts).toHaveLength(2);
    expect(posts[1]?.key).toBe(posts[0]?.key);
    expect(posts[1]?.body).toEqual(posts[0]?.body);
    expect(s.rows()).toHaveLength(1);
  });

  it('an unknown outcome, then another input: a new action with a new key', async () => {
    const s = await openHttp({ post: (n) => (n === 1 ? 503 : 201) });
    await click('Добавить отпуск');
    pick(ID.anna);
    await click('Сохранить отпуск');
    await within(dialog()).findByRole('alert');
    await click('К списку');
    await click('Добавить отпуск');
    pick(ID.you);
    await click('Сохранить отпуск');
    await screen.findByText('Отпуск сохранён.');
    const posts = writes(s, 'POST');
    expect(posts).toHaveLength(2);
    expect(posts[1]?.key).not.toBe(posts[0]?.key);
    expect((posts[1]?.body as Row).user_id).toBe(ID.you);
  });

  it(`refuses an answer of GET /vacations longer than ${String(MAX_CALENDAR_VACATIONS)} rows: an error with a retry, no list`, async () => {
    const row = (i: number) => ({ id: `0c000000-0000-4000-8000-${String(i).padStart(12, '0')}`, user_id: ID.anna, starts_at: '2026-12-01T00:00:00.000Z', ends_at: '2026-12-02T00:00:00.000Z' });
    await openHttp({ list: () => Array.from({ length: MAX_CALENDAR_VACATIONS + 1 }, (_, i) => row(i)) }, 'Не удалось загрузить отпуска.');
    expect(within(dialog()).queryByRole('list')).toBeNull();
    expect(within(dialog()).getByRole('button', { name: 'Повторить' })).toBeTruthy();
    expect(within(dialog()).getByRole('button', { name: 'Добавить отпуск' }).hasAttribute('disabled')).toBe(true);
    // the limit itself: exactly MAX rows are read, one more is not
    expect(calendarList(Array.from({ length: MAX_CALENDAR_VACATIONS }, (_, i) => row(i)))).toHaveLength(MAX_CALENDAR_VACATIONS);
    expect(() => calendarList(Array.from({ length: MAX_CALENDAR_VACATIONS + 1 }, (_, i) => row(i)))).toThrow();
  });
});
