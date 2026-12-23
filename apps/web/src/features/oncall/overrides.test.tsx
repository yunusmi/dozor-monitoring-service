// T-367: the list of overrides of the shown days (GET /schedules/{id}/overrides) and their deletion (DELETE .../overrides/{override_id}):
// who sees Delete, the confirmation, and every answer of the API (204, 404 already gone, 409 invalid_state, 403, unknown outcome), on
// the fake source and on the real HTTP source behind the real page.
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ApiError } from '../../app/public';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { createFakeOnCallSource, SAMPLE_PEOPLE, SAMPLE_SCHEDULES, type FakeOptions } from './fake';
import { renderOnCall, renderOnCallHttp, type Member } from './harness.test-utils';
import { deleteOutcomeOf } from './Overrides';
import { MAX_OVERRIDES_LISTED, parseOverrideList, type OverrideRow } from './source';

afterEach(() => {
  cleanup();
  expect(takeUnexpectedErrors()).toEqual([]);
});
beforeEach(() => {
  localStorage.clear();
});

// Thursday 2026-12-03 12:00 Moscow; the grid shows Mon 30 Nov .. Sun 13 Dec.
const NOW = Date.parse('2026-12-03T09:00:00Z');
const clock = () => NOW;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const OWNER: Member = { role: 'owner' };
const SCHEDULE = (() => {
  const first = SAMPLE_SCHEDULES[0];
  if (first === undefined) throw new Error('fixture');
  return first;
})();

const running: OverrideRow = { id: 'ov-run', kind: 'manual', createdAt: NOW - DAY, userId: 'u-mark', startsAt: NOW - HOUR, endsAt: NOW + DAY };
const future: OverrideRow = { id: 'ov-next', kind: 'swap', createdAt: NOW - DAY, userId: 'u-igor', startsAt: NOW + 3 * DAY, endsAt: NOW + 4 * DAY };
const ended: OverrideRow = { id: 'ov-old', kind: 'manual', createdAt: NOW - 3 * DAY, userId: 'u-anna', startsAt: NOW - 2 * DAY, endsAt: NOW - DAY };
/** Ends exactly at the clock: it has ended (the API: `endsAt > now` is still running). */
const endsNow: OverrideRow = { id: 'ov-edge', kind: 'manual', createdAt: NOW - 3 * DAY, userId: 'u-you', startsAt: NOW - 3 * HOUR, endsAt: NOW };

const card = () => screen.getByRole('region', { name: 'Подмены' });
const deleteButtons = () => within(card()).queryAllByRole('button', { name: /^Удалить подмену:/ });

async function openFake(options: FakeOptions = {}, member: Member = OWNER) {
  const source = createFakeOnCallSource([SCHEDULE], SAMPLE_PEOPLE, { now: clock, overrides: [ended, endsNow, running, future], ...options });
  await renderOnCall(source, member, clock);
  await screen.findByRole('list', { name: member.locale === 'en' ? 'Result' : 'Итог' });
  return source;
}

describe('the outcome of a delete', () => {
  const api = (code: ConstructorParameters<typeof ApiError>[0]['code'], status: number, field?: string) => new ApiError({ code, status, message: 'x', field });

  it('404 is a note (already gone), 409 invalid_state a problem; both read the data again', () => {
    expect(deleteOutcomeOf(api('not_found', 404))).toEqual({ key: 'deleteGone', tone: 'note', refresh: true });
    expect(deleteOutcomeOf(api('invalid_state', 409, 'params.override_id'))).toEqual({ key: 'deleteRefused', tone: 'problem', refresh: true });
    for (const code of ['forbidden', 'insufficient_scope', 'env_scope_denied'] as const) expect(deleteOutcomeOf(api(code, 403))).toEqual({ key: 'failForbidden', tone: 'problem', refresh: false });
    expect(deleteOutcomeOf(api('validation_failed', 400, 'params.override_id'))).toEqual({ key: 'deleteFailed', tone: 'problem', refresh: false });
    expect(deleteOutcomeOf(api('rate_limited', 429))).toEqual({ key: 'deleteFailed', tone: 'problem', refresh: false });
  });

  it('an unknown outcome (5xx, timeout, network) may have deleted it: says so and reads again', () => {
    expect(deleteOutcomeOf(api('internal', 503))).toEqual({ key: 'deleteMaybe', tone: 'problem', refresh: true });
    expect(deleteOutcomeOf(Object.assign(new Error('t'), { name: 'TimeoutError' }))).toEqual({ key: 'deleteMaybe', tone: 'problem', refresh: true });
    expect(deleteOutcomeOf(Object.assign(new Error('n'), { mayHaveBeenApplied: true }))).toEqual({ key: 'deleteMaybe', tone: 'problem', refresh: true });
    expect(deleteOutcomeOf(new Error('boom'))).toEqual({ key: 'deleteFailed', tone: 'problem', refresh: false });
    expect(deleteOutcomeOf(undefined)).toEqual({ key: 'deleteFailed', tone: 'problem', refresh: false });
  });
});

describe('parsing GET .../overrides', () => {
  const row = {
    id: '0b000000-0000-4000-8000-000000000001', schedule_id: '0b000000-0000-4000-8000-000000000002', user_id: '0b000000-0000-4000-8000-000000000003',
    starts_at: '2026-12-03T00:00:00Z', ends_at: '2026-12-04T00:00:00Z', created_by: '0b000000-0000-4000-8000-000000000004', kind: 'manual',
    created_at: '2026-12-01T00:00:00Z', swap_request_id: null,
  };

  it('reads the rows sorted by start, then id; a swap stays a swap, an author who left is no author', () => {
    const swap = { ...row, id: '0b000000-0000-4000-8000-000000000009', starts_at: '2026-12-02T00:00:00Z', kind: 'swap', created_by: null };
    const sameStart = { ...row, id: '0b000000-0000-4000-8000-000000000000' };
    const parsed = parseOverrideList([row, swap, sameStart]);
    expect(parsed.map((o) => o.id)).toEqual([swap.id, sameStart.id, row.id]);
    expect(parsed[0]).toEqual({ id: swap.id, kind: 'swap', createdAt: Date.parse(row.created_at), userId: row.user_id, startsAt: Date.parse('2026-12-02T00:00:00Z'), endsAt: Date.parse(row.ends_at) });
    expect(parsed[2]?.createdBy).toBe(row.created_by);
    expect(parseOverrideList([])).toEqual([]);
  });

  it('one unreadable row makes the whole answer unreadable (never a shortened list, never a Delete aimed wrong)', () => {
    const broken: unknown[] = [null, 'x', { ...row, id: 7 }, { ...row, id: undefined },{ ...row, user_id: undefined }, { ...row, starts_at: 'yesterday' }, { ...row, ends_at: row.starts_at }, { ...row, ends_at: '2026-12-01T00:00:00Z' }];
    for (const b of broken) expect(() => parseOverrideList([row, b]), JSON.stringify(b)).toThrow(TypeError);
    expect(() => parseOverrideList({ items: [row] })).toThrow(TypeError);
    expect(() => parseOverrideList(undefined)).toThrow(TypeError);
  });

  it('more rows than the contract allows are not read; exactly the limit is', () => {
    expect(MAX_OVERRIDES_LISTED).toBe(2000);
    expect(parseOverrideList(Array.from({ length: MAX_OVERRIDES_LISTED }, () => row))).toHaveLength(MAX_OVERRIDES_LISTED);
    expect(() => parseOverrideList(Array.from({ length: MAX_OVERRIDES_LISTED + 1 }, () => row))).toThrow(TypeError);
  });

  it('a kind of a newer server reads as a plain override', () => {
    expect(parseOverrideList([{ ...row, kind: 'auto_cover' }])[0]?.kind).toBe('manual');
  });
});

describe('the list and Delete (fake source)', () => {
  it('lists the overrides of the shown days in time order; Delete only on those that have not ended (ending exactly now has ended)', async () => {
    await openFake();
    const list = await within(card()).findByRole('list', { name: 'Подмены в эти 14 дней' });
    const items = within(list).getAllByRole('listitem');
    expect(items.map((li) => li.textContent?.split(':')[0])).toEqual(['Аня Ковалёва', 'Вы', 'Марк Лебедев', 'Игорь Савин']);
    expect(items[0]?.textContent).toMatch(/закончилась$/);
    expect(items[1]?.textContent).toMatch(/закончилась$/);
    expect(items[3]?.textContent).toMatch(/обмен сменами/);
    expect(within(items[0] as HTMLElement).queryByRole('button')).toBeNull();
    expect(within(items[1] as HTMLElement).queryByRole('button')).toBeNull();
    expect(deleteButtons().map((b) => b.getAttribute('aria-label'))).toEqual([
      expect.stringMatching(/^Удалить подмену: Марк Лебедев, 3 дек.*11:00 — 4 дек.*12:00$/),
      expect.stringMatching(/^Удалить подмену: Игорь Савин, 6 дек.*12:00 — 7 дек.*12:00$/),
    ]);
  });

  for (const member of [{ role: 'viewer' }, { role: 'engineer', unrestrictedScope: false }] satisfies Member[]) {
    it(`no Delete for ${member.role}${member.unrestrictedScope === false ? ' limited to some environments' : ''}: the list only`, async () => {
      await openFake({}, member);
      await within(card()).findByRole('list', { name: 'Подмены в эти 14 дней' });
      expect(within(card()).queryAllByRole('button')).toEqual([]);
    });
  }

  it('an engineer without an environment limit may delete', async () => {
    await openFake({}, { role: 'engineer' });
    await within(card()).findByRole('list', { name: 'Подмены в эти 14 дней' });
    expect(deleteButtons()).toHaveLength(2);
  });

  it('Delete asks first; Cancel deletes nothing', async () => {
    const source = await openFake();
    await within(card()).findByRole('list');
    fireEvent.click(deleteButtons()[0] as HTMLElement);
    const dialog = await screen.findByRole('alertdialog', { name: 'Удалить подмену?' });
    expect(within(dialog).getByText(/^Подмена «Марк Лебедев, 3 дек.*» будет удалена/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Отмена' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(source.calls).not.toContain('deleteOverride');
    expect(source.state().overrides).toHaveLength(4);
  });

  it('confirmed: deletes that one override, says so, reads the data again and the row goes', async () => {
    const source = await openFake();
    await within(card()).findByRole('list');
    const windows = source.calls.filter((c) => c === 'window').length;
    fireEvent.click(deleteButtons()[0] as HTMLElement);
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Удалить подмену' }));
    expect(await within(card()).findByText('Подмена удалена.')).toBeTruthy();
    expect(source.state().overrides.map((o) => o.id).sort()).toEqual(['ov-edge', 'ov-next', 'ov-old']);
    expect(source.calls.filter((c) => c === 'deleteOverride')).toHaveLength(1);
    await waitFor(() => expect(source.calls.filter((c) => c === 'window').length).toBeGreaterThan(windows));
    await waitFor(() => expect(deleteButtons()).toHaveLength(1));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    // the focus is on the heading of the card, where the outcome is said, never lost to the page
    await waitFor(() => expect(document.activeElement?.textContent).toBe('Подмены'));
  });

  it('already deleted by somebody else (404): a short note, a refresh, the row goes; not an error', async () => {
    const source = await openFake();
    await within(card()).findByRole('list');
    // the live region of the note is there before any outcome: empty and visually hidden (a region mounted with its text is often not read)
    const region = within(card()).getByRole('status');
    expect(region.textContent).toBe('');
    expect(region.className).toBe('dz-sr-only');
    fireEvent.click(deleteButtons()[0] as HTMLElement);
    // somebody else deletes it while the dialog is open
    await source.deleteOverride(SCHEDULE.id, 'ov-run');
    const lists = source.calls.filter((c) => c === 'overrides').length;
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Удалить подмену' }));
    const note = await within(card()).findByText('Эту подмену уже удалили. Данные обновлены.');
    expect(note).toBe(region);
    expect(note.className).toBe('oncall-quiet');
    expect(within(card()).queryByRole('alert')).toBeNull();
    await waitFor(() => expect(source.calls.filter((c) => c === 'overrides').length).toBeGreaterThan(lists));
    await waitFor(() => expect(deleteButtons()).toHaveLength(1));
  });

  it('refused (409 invalid_state): a clear reason, a refresh, the override stays', async () => {
    const source = await openFake({ fail: (a) => (a === 'deleteOverride' ? new ApiError({ code: 'invalid_state', status: 409, message: 'x', field: 'params.override_id' }) : null) });
    await within(card()).findByRole('list');
    const lists = source.calls.filter((c) => c === 'overrides').length;
    fireEvent.click(deleteButtons()[0] as HTMLElement);
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Удалить подмену' }));
    const alert = await within(card()).findByRole('alert');
    expect(alert.textContent).toMatch(/^Сервер не дал удалить подмену: она уже закончилась.*и в основном, и в резервном слое.*слишком много подмен\. Данные обновлены\.$/);
    await waitFor(() => expect(source.calls.filter((c) => c === 'overrides').length).toBeGreaterThan(lists));
    expect(source.state().overrides).toHaveLength(4);
    expect(deleteButtons()).toHaveLength(2);
    expect(within(card()).queryByText('Подмена удалена.')).toBeNull();
    // a problem is an alert; the note region stays empty
    expect(within(card()).getByRole('status').textContent).toBe('');
  });

  it('the fake refuses an override that has ended as the API does (409 invalid_state) and a missing one (404)', async () => {
    const source = createFakeOnCallSource([SCHEDULE], SAMPLE_PEOPLE, { now: clock, overrides: [ended, endsNow, running] });
    await expect(source.deleteOverride(SCHEDULE.id, 'ov-old')).rejects.toMatchObject({ code: 'invalid_state', status: 409, field: 'params.override_id' });
    await expect(source.deleteOverride(SCHEDULE.id, 'ov-edge')).rejects.toMatchObject({ code: 'invalid_state' });
    await expect(source.deleteOverride(SCHEDULE.id, 'ov-nope')).rejects.toMatchObject({ code: 'not_found', status: 404 });
    await source.deleteOverride(SCHEDULE.id, 'ov-run');
    await expect(source.deleteOverride(SCHEDULE.id, 'ov-run')).rejects.toMatchObject({ code: 'not_found' });
    expect(source.state().overrides.map((o) => o.id)).toEqual(['ov-old', 'ov-edge']);
  });

  it('no rights after all (403): says so, no refresh', async () => {
    const source = await openFake({ fail: (a) => (a === 'deleteOverride' ? new ApiError({ code: 'forbidden', status: 403, message: 'x' }) : null) });
    await within(card()).findByRole('list');
    const lists = source.calls.filter((c) => c === 'overrides').length;
    fireEvent.click(deleteButtons()[0] as HTMLElement);
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Удалить подмену' }));
    expect((await within(card()).findByRole('alert')).textContent).toBe('Недостаточно прав для этого действия.');
    expect(source.calls.filter((c) => c === 'overrides').length).toBe(lists);
  });

  it('while the delete runs: the confirm button is busy, Cancel and the other Delete are disabled', async () => {
    let release: () => void = () => undefined;
    const inner = createFakeOnCallSource([SCHEDULE], SAMPLE_PEOPLE, { now: clock, overrides: [running, future] });
    const source = { ...inner, deleteOverride: (...a: Parameters<typeof inner.deleteOverride>) => new Promise<void>((resolve, reject) => { release = () => { inner.deleteOverride(...a).then(resolve, reject); }; }) };
    await renderOnCall(source, OWNER, clock);
    await within(await screen.findByRole('region', { name: 'Подмены' })).findByRole('list');
    fireEvent.click(deleteButtons()[0] as HTMLElement);
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Удалить подмену' }));
    await waitFor(() => expect(within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Отмена' }).disabled).toBe(true));
    release();
    expect(await within(card()).findByText('Подмена удалена.')).toBeTruthy();
  });

  it('no overrides: says so; a failed read says so with a retry', async () => {
    let fail = true;
    await openFake({ overrides: [], fail: (a) => (a === 'overrides' && fail ? new ApiError({ code: 'forbidden', status: 403, message: 'x' }) : null) });
    expect(await within(card()).findByText('Не удалось загрузить подмены.')).toBeTruthy();
    // the board stays
    expect(screen.getByRole('list', { name: 'Итог' })).toBeTruthy();
    fail = false;
    fireEvent.click(within(card()).getByRole('button', { name: 'Загрузить подмены ещё раз' }));
    expect(await within(card()).findByText('В эти 14 дней подмен нет.')).toBeTruthy();
  });

  it('English', async () => {
    await openFake({ fail: (a) => (a === 'deleteOverride' ? new ApiError({ code: 'invalid_state', status: 409, message: 'x' }) : null) }, { role: 'owner', locale: 'en' });
    const en = screen.getByRole('region', { name: 'Overrides' });
    await within(en).findByRole('list', { name: 'Overrides in these 14 days' });
    fireEvent.click(within(en).getAllByRole('button', { name: /^Delete override: Марк Лебедев/ })[0] as HTMLElement);
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete the override?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete override' }));
    expect((await within(en).findByRole('alert')).textContent).toMatch(/^The server refused to delete the override: it has ended/);
  });
});

// ---- the real page on the real HTTP source -------------------------------------------------------------------------------------------

const ID = {
  schedule: '0c000000-0000-4000-8000-000000000001',
  layer: '0c000000-0000-4000-8000-000000000002',
  anna: '0c000000-0000-4000-8000-0000000000a1',
  you: '0c000000-0000-4000-8000-0000000000a2',
  ovr: '0c000000-0000-4000-8000-0000000000f1',
};

interface Seen { method: string; path: string; body: unknown }

/** The HTTP source uses the real clock: the override runs from an hour ago to a day ahead of it. */
function server(del: () => number) {
  const seen: Seen[] = [];
  const now = Date.now();
  const stored = {
    id: ID.schedule, name: 'Backend', team: null, timezone: 'Europe/Moscow', anchor_date: '2026-11-27', handoff_dow: 5, handoff_time: '10:00',
    layers: [{ id: ID.layer, kind: 'primary', rotation_days: 7, members: [ID.anna, ID.you], offset_days: 0, restrictions: null }],
  };
  let overrides = [{
    id: ID.ovr, schedule_id: ID.schedule, user_id: ID.you, starts_at: new Date(now - HOUR).toISOString(), ends_at: new Date(now + DAY).toISOString(),
    created_by: ID.anna, kind: 'manual', created_at: new Date(now - DAY).toISOString(), swap_request_id: null,
  }];
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const fetchFn: typeof fetch = (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://dozor.test');
    const method = init?.method ?? 'GET';
    seen.push({ method, path: url.pathname, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined });
    const p = url.pathname;
    if (p === '/api/v1/schedules' && method === 'GET') return Promise.resolve(json(200, [stored]));
    if (/^\/api\/v1\/orgs\/[^/]+\/members$/.test(p)) {
      return Promise.resolve(json(200, [ID.anna, ID.you].map((user_id, i) => ({ user_id, email: `p${String(i)}@example.com`, name: i === 0 ? 'Аня Ковалёва' : 'Вы', role: 'engineer', env_scope: null, teams: [] }))));
    }
    if (p === `/api/v1/schedules/${ID.schedule}/timeline`) {
      const seg = { user_id: ID.anna, starts_at: url.searchParams.get('from'), ends_at: url.searchParams.get('to'), source: 'layer' };
      return Promise.resolve(json(200, { layers: [{ layer_id: ID.layer, kind: 'primary', segments: [seg] }], warnings: [] }));
    }
    if (p === `/api/v1/schedules/${ID.schedule}/vacations`) return Promise.resolve(json(200, []));
    if (p === `/api/v1/schedules/${ID.schedule}/overrides` && method === 'GET') return Promise.resolve(json(200, overrides));
    if (p === `/api/v1/schedules/${ID.schedule}/overrides/${ID.ovr}` && method === 'DELETE') {
      const status = del();
      if (status === 204) {
        overrides = [];
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      if (status === 404) overrides = [];
      const code = status === 404 ? 'not_found' : status === 409 ? 'invalid_state' : 'internal';
      return Promise.resolve(json(status, { error: { code, message: 'm', ...(status === 409 ? { field: 'params.override_id' } : {}) } }));
    }
    return Promise.resolve(json(404, { error: { code: 'not_found', message: `no route ${method} ${p}` } }));
  };
  return { fetchFn, seen };
}

async function openHttp(del: () => number) {
  const s = server(del);
  await renderOnCallHttp(s.fetchFn, OWNER);
  await screen.findByRole('list', { name: 'Итог' });
  await within(card()).findByRole('list', { name: 'Подмены в эти 14 дней' });
  return s;
}

const confirmDelete = async () => {
  fireEvent.click(deleteButtons()[0] as HTMLElement);
  fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Удалить подмену' }));
};

describe('HTTP: the real source', () => {
  it('204: DELETE /schedules/{id}/overrides/{override_id} with no body, then the data is read again and the row goes', async () => {
    const { seen } = await openHttp(() => 204);
    expect(within(card()).getByRole('listitem').textContent).toMatch(/^Вы: /);
    const reads = seen.filter((c) => c.method === 'GET' && c.path.endsWith('/overrides')).length;
    await confirmDelete();
    expect(await within(card()).findByText('Подмена удалена.')).toBeTruthy();
    expect(seen.filter((c) => c.method === 'DELETE')).toEqual([{ method: 'DELETE', path: `/api/v1/schedules/${ID.schedule}/overrides/${ID.ovr}`, body: undefined }]);
    await waitFor(() => expect(seen.filter((c) => c.method === 'GET' && c.path.endsWith('/overrides')).length).toBeGreaterThan(reads));
    expect(await within(card()).findByText('В эти 14 дней подмен нет.')).toBeTruthy();
  });

  it('404: the note that it was already removed, a refresh, one DELETE only', async () => {
    const { seen } = await openHttp(() => 404);
    await confirmDelete();
    expect(await within(card()).findByText('Эту подмену уже удалили. Данные обновлены.')).toBeTruthy();
    expect(await within(card()).findByText('В эти 14 дней подмен нет.')).toBeTruthy();
    expect(seen.filter((c) => c.method === 'DELETE')).toHaveLength(1);
  });

  it('409 invalid_state: the reason, a refresh, the row stays, one DELETE only', async () => {
    const { seen } = await openHttp(() => 409);
    const reads = seen.filter((c) => c.method === 'GET' && c.path.endsWith('/overrides')).length;
    await confirmDelete();
    expect((await within(card()).findByRole('alert')).textContent).toMatch(/^Сервер не дал удалить подмену/);
    await waitFor(() => expect(seen.filter((c) => c.method === 'GET' && c.path.endsWith('/overrides')).length).toBeGreaterThan(reads));
    expect(deleteButtons()).toHaveLength(1);
    expect(seen.filter((c) => c.method === 'DELETE')).toHaveLength(1);
  });

  it('503: the outcome is unknown; says so, never repeats the DELETE by itself', async () => {
    const { seen } = await openHttp(() => 503);
    await confirmDelete();
    expect((await within(card()).findByRole('alert', undefined, { timeout: 8000 })).textContent).toMatch(/возможно, подмена уже удалена/);
    expect(seen.filter((c) => c.method === 'DELETE')).toHaveLength(1);
  });
});
