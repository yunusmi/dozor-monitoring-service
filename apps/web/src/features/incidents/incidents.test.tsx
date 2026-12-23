import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../app/public';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { clockText, hasForbiddenCharacters, secondsUntil, toLf } from './text';
import { allowedActions, canWriteIncidents } from './rules';
import { createFakeIncidentsSource, MEMBER, UNLISTED, sampleIncidents, uuid, type FakeIncidents, type FakeOptions } from './fake';
import { IncidentsView } from './IncidentsPage';
import { createHttpIncidentsSource, type IncidentsSource } from './source';
import { readSummary, summaryState } from './present';
import { ENV_ID, manualClock, mount, T0, type Who } from './harness.test-utils';
import type { IncidentDetailRecord } from './contract';

const OWNER: Who = { role: 'owner' };
const ENGINEER: Who = { role: 'engineer' };
const VIEWER: Who = { role: 'viewer' };
const WAITING = uuid(1);

beforeEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute('data-theme');
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  expect(takeUnexpectedErrors()).toEqual([]);
});

function fakeOf(options: FakeOptions = {}, rows?: IncidentDetailRecord[]): FakeIncidents {
  return createFakeIncidentsSource(rows ?? sampleIncidents(T0), { now: () => T0, ...options });
}

async function openList(source: IncidentsSource = fakeOf(), who: Who = OWNER) {
  const app = await mount(<IncidentsView source={source} />, who, manualClock());
  return { app, source };
}

describe('what the screen offers (mirror of core)', () => {
  it('ack only before the acknowledgement, escalate and resolve until resolved, never for a viewer or an unknown role or status', () => {
    const open = { unrestrictedScope: true, envInScope: true };
    expect(allowedActions('triggered', 'engineer', open)).toEqual({ ack: true, escalate: true, resolve: true, note: true, statusPage: true });
    expect(allowedActions('acknowledged', 'admin', open)).toEqual({ ack: false, escalate: true, resolve: true, note: true, statusPage: true });
    expect(allowedActions('resolved', 'owner', open)).toEqual({ ack: false, escalate: false, resolve: false, note: true, statusPage: false });
    for (const status of ['triggered', 'acknowledged', 'resolved']) {
      for (const role of ['viewer', 'superuser', undefined]) expect(Object.values(allowedActions(status, role, open)).some(Boolean)).toBe(false);
    }
    expect(Object.values(allowedActions('paused', 'owner', open)).some(Boolean)).toBe(false);
    expect(canWriteIncidents('engineer')).toBe(true);
    expect(canWriteIncidents('Owner')).toBe(false);
  });
  it('a limited member (Q-51): no status page, and writes only in their own environments; unknown scope is limited', () => {
    expect(allowedActions('triggered', 'engineer', { unrestrictedScope: false, envInScope: true })).toEqual({ ack: true, escalate: true, resolve: true, note: true, statusPage: false });
    expect(Object.values(allowedActions('triggered', 'owner', { unrestrictedScope: false, envInScope: false })).some(Boolean)).toBe(false);
    expect(Object.values(allowedActions('triggered', 'owner', { unrestrictedScope: undefined, envInScope: false })).some(Boolean)).toBe(false);
    expect(allowedActions('triggered', 'owner', { unrestrictedScope: undefined, envInScope: true }).statusPage).toBe(false);
  });
});

describe('text helpers', () => {
  it('rejects control, zero width and direction characters, allows line breaks only where asked', () => {
    expect(hasForbiddenCharacters('ok text', false)).toBe(false);
    for (const cp of [0x00, 0x07, 0x1b, 0x7f, 0x85, 0x200b, 0x200e, 0x202e, 0x2066, 0xfeff]) expect(hasForbiddenCharacters(`a${String.fromCodePoint(cp)}b`, true)).toBe(true);
    expect(hasForbiddenCharacters('a\nb', true)).toBe(false);
    expect(hasForbiddenCharacters('a\nb', false)).toBe(true);
    expect(toLf('a\r\nb\rc')).toBe('a\nb\nc');
  });
  it('formats the countdown and never goes below zero', () => {
    expect(clockText(272)).toBe('4:32');
    expect(clockText(3725)).toBe('1:02:05');
    expect(clockText(-5)).toBe('0:00');
    expect(secondsUntil('2026-12-03T03:15:10.000Z', T0)).toBe(10);
    expect(secondsUntil('nonsense', T0)).toBeNull();
  });
  it('reads the summary tolerantly: an unreadable document is "no summary"', () => {
    expect(readSummary(null)).toBeNull();
    expect(readSummary({ happening: 42 })).toBeNull();
    expect(readSummary({ happening: 'x', actions: ['a', 3], sources: 'nope' })).toMatchObject({ happening: 'x', actions: ['a'], sources: [] });
    expect(readSummary({ happening: 'x', sources: ['a'] })?.sources).toEqual([{ kind: null, label: 'a' }]);
    expect(readSummary({ happening: 'x', sources: ['a'], source_refs: [{ kind: 'deploy', label: 'v1' }, { kind: 'alien', label: 'b' }, { label: 5 }, 'x'] })?.sources).toEqual([
      { kind: 'deploy', label: 'v1' },
      { kind: null, label: 'b' },
    ]);
  });
  it('reads the state of the AI document (T-082)', () => {
    expect(summaryState(null)).toEqual({ kind: 'none' });
    expect(summaryState({ state: 'unavailable', reason: 'not_configured' })).toEqual({ kind: 'unavailable' });
    expect(summaryState({ state: 'pending' })).toEqual({ kind: 'pending' });
    expect(summaryState({ state: 'failed' })).toEqual({ kind: 'failed' });
    expect(summaryState({ state: 'weird', happening: 'x' })).toEqual({ kind: 'none' });
    expect(summaryState({ state: 'ready', happening: 'x' })).toMatchObject({ kind: 'ready', summary: { happening: 'x' } });
    expect(summaryState({ happening: 'x' })).toMatchObject({ kind: 'ready' });
    expect(summaryState({ state: 'ready' })).toEqual({ kind: 'none' });
  });
});

describe('the HTTP source', () => {
  const incident = sampleIncidents(T0)[0] as IncidentDetailRecord;
  const row = (n: number) => ({ ...incident, id: uuid(n), number: n, started_at: new Date(T0 - n * 1000).toISOString() });
  type Call = { path: string; query?: Record<string, unknown>; method?: string; body?: unknown; idempotencyKey?: string };
  const stub = (answers: unknown[]) => {
    const calls: Call[] = [];
    let i = 0;
    const api = {
      request: vi.fn((o: Call & { parse: (raw: unknown) => unknown }) => {
        calls.push({ path: o.path, ...(o.query === undefined ? {} : { query: o.query }), ...(o.method === undefined ? {} : { method: o.method }), ...(o.body === undefined ? {} : { body: o.body }), ...(o.idempotencyKey === undefined ? {} : { idempotencyKey: o.idempotencyKey }) });
        const answer = answers[Math.min(i, answers.length - 1)];
        i += 1;
        try { return Promise.resolve(o.parse(answer)); } catch (e) { return Promise.reject(e instanceof Error ? e : new Error('parse')); }
      }),
    };
    return { calls, source: createHttpIncidentsSource(api as unknown as Parameters<typeof createHttpIncidentsSource>[0]) };
  };
  const signal = new AbortController().signal;

  it('Q-101: the assignee goes to the API lower-cased (it matches acked_by), a missing one is not sent', async () => {
    const { calls, source } = stub([{ items: [], next_cursor: null }]);
    await source.list({ view: 'resolved', envId: null, assignee: 'ABCDEF00-0000-4000-8000-000000000001', from: null, cursor: null, signal });
    expect(calls[0]?.query).toMatchObject({ assignee: 'abcdef00-0000-4000-8000-000000000001' });
    await source.list({ view: 'resolved', envId: null, assignee: null, from: null, cursor: null, signal });
    expect(calls[1]?.query).not.toHaveProperty('assignee');
  });
  it('A2 context: the graph by environment, the raw results of the check (ended at the resolution), the members of the company', async () => {
    const { calls, source } = stub([{ nodes: [], edges: [] }, { points: [] }, { points: [] }, []]);
    await source.graph(ENV_ID, signal);
    await source.results({ checkId: uuid(801), envId: ENV_ID, from: null, to: null, signal });
    await source.results({ checkId: uuid(801), envId: ENV_ID, from: '2026-12-02T03:00:00.000Z', to: '2026-12-03T03:00:00.000Z', signal });
    await source.members('org/1', signal);
    expect(calls[0]).toEqual({ path: '/services/graph', query: { env: ENV_ID } });
    expect(calls[1]).toEqual({ path: `/checks/${uuid(801)}/results`, query: { env: ENV_ID, limit: 100 } });
    expect(calls[2]?.query).toEqual({ env: ENV_ID, limit: 100, from: '2026-12-02T03:00:00.000Z', to: '2026-12-03T03:00:00.000Z' });
    // an id goes into the path encoded
    expect(calls[3]).toEqual({ path: '/orgs/org%2F1/members' });
  });
  it('escalate sends the level the screen saw as expect_level; without one it sends no body', async () => {
    const { calls, source } = stub([row(8), row(8)]);
    await source.escalate(uuid(8), 'k1', 2);
    await source.escalate(uuid(8), 'k2');
    expect(calls[0]?.body).toEqual({ expect_level: 2 });
    expect(calls[1]).not.toHaveProperty('body');
  });
  it('the incident reads escalation_level, manual and has_postmortem; the source asks no GET of the postmortem', async () => {
    const { calls, source } = stub([{ items: [{ ...row(9), escalation_level: 2, manual: true, has_postmortem: true }], next_cursor: null }]);
    const page = await source.list({ view: 'all', envId: null, assignee: null, from: null, cursor: null, signal });
    expect(page.items[0]).toMatchObject({ escalation_level: 2, manual: true, has_postmortem: true });
    expect(calls.every((c) => !c.path.includes('postmortem'))).toBe(true);
    expect('hasPostmortem' in source).toBe(false);
  });
  it('open = triggered + acknowledged, merged newest first, env and assignee passed on, flagged partial when a page is full', async () => {
    const { calls, source } = stub([{ items: [row(1), row(3)], next_cursor: null }, { items: [row(2)], next_cursor: 'more' }]);
    const page = await source.list({ view: 'open', envId: ENV_ID, assignee: 'me-id', from: '2026-01-01T00:00:00.000Z', cursor: null, signal });
    expect(page.items.map((r) => r.number)).toEqual([1, 2, 3]);
    expect(page.partial).toBe(true);
    expect(calls.map((c) => c.query?.['status'])).toEqual(['triggered', 'acknowledged']);
    expect(calls[0]?.query).toMatchObject({ env: ENV_ID, assignee: 'me-id', limit: 200 });
    expect(calls[0]?.query).not.toHaveProperty('from');
  });
  it('the same incident in both open answers sorts without an error (equal ids compare as equal)', async () => {
    const { source } = stub([{ items: [row(4)], next_cursor: null }, { items: [row(4)], next_cursor: null }]);
    const page = await source.list({ view: 'open', envId: null, assignee: null, from: null, cursor: null, signal });
    expect(page.items).toHaveLength(2);
  });
  it('resolved pages by cursor; a row that breaks the contract fails the whole page', async () => {
    const ok = stub([{ items: [row(5)], next_cursor: 'c2' }]);
    const page = await ok.source.list({ view: 'resolved', envId: null, assignee: null, from: '2026-11-01T00:00:00.000Z', cursor: 'c1', signal });
    expect(page.nextCursor).toBe('c2');
    expect(ok.calls[0]?.query).toMatchObject({ status: 'resolved', cursor: 'c1', from: '2026-11-01T00:00:00.000Z', limit: 50 });
    const broken = stub([{ items: [{ ...row(6), number: 'x' }], next_cursor: null }]);
    await expect(broken.source.list({ view: 'all', envId: null, assignee: null, from: null, cursor: null, signal })).rejects.toBeInstanceOf(TypeError);
  });
  it('an unknown status or severity of a newer server is kept, not an error', async () => {
    const { source } = stub([{ items: [{ ...row(7), status: 'snoozed', severity: 'fatal' }], next_cursor: null }]);
    const page = await source.list({ view: 'all', envId: null, assignee: null, from: null, cursor: null, signal });
    expect(page.items[0]).toMatchObject({ status: 'snoozed', severity: 'fatal' });
  });
  it('posts with the key of the action to the documented paths; ack says where it came from', async () => {
    const detail = { ...row(8), events: [], events_next_cursor: null, alerts: [] };
    const ev = { id: uuid(9), at: new Date(T0).toISOString(), type: 'note', actor_id: null, data: { text: 'x' } };
    const { calls, source } = stub([row(8), row(8), row(8), ev, ev, detail]);
    await source.ack(uuid(8), 'k1');
    await source.escalate(uuid(8), 'k2');
    await source.resolve(uuid(8), 'k3');
    await source.note(uuid(8), 'hello', 'k4');
    await source.statusPage(uuid(8), 'monitoring', 'text', 'k5');
    await source.get({ id: uuid(8), eventsCursor: 'cur', signal });
    expect(calls.map((c) => `${c.method ?? 'GET'} ${c.path.replace(uuid(8), '{id}')} ${c.idempotencyKey ?? ''}`)).toEqual([
      'POST /incidents/{id}/ack k1', 'POST /incidents/{id}/escalate k2', 'POST /incidents/{id}/resolve k3', 'POST /incidents/{id}/notes k4', 'POST /incidents/{id}/status-page k5', 'GET /incidents/{id} ',
    ]);
    expect(calls[0]?.body).toEqual({ source: 'web' });
    expect(calls[3]?.body).toEqual({ text: 'hello' });
    expect(calls[4]?.body).toEqual({ state: 'monitoring', message: 'text' });
    expect(calls[5]?.query).toMatchObject({ events_cursor: 'cur', events_limit: 200 });
  });
});

describe('I1: the list', () => {
  it('shows the open incidents first and highlighted, the count in the tab, grey for the rest', async () => {
    await openList();
    expect((await screen.findByRole<HTMLInputElement>('radio', { name: 'Открытые · 2' })).checked).toBe(true);
    const table = await screen.findByRole('table', { name: 'Инциденты' });
    // the rows arrive after the table: wait for the header row and both incidents
    const rows = (await waitFor(() => {
      const all = within(table).getAllByRole('row');
      expect(all).toHaveLength(3);
      return all;
    })).slice(1);
    expect(rows).toHaveLength(2);
    const first = rows[0] as HTMLElement;
    const second = rows[1] as HTMLElement;
    expect(first.className).toContain('inc-row-open');
    expect((within(first).getByRole('link', { name: 'gateway: /push-api/health отвечает 503' })).getAttribute('href')).toBe(`/incidents/${WAITING}`);
    expect(within(first).getByText('Ждёт подтверждения')).toBeTruthy();
    expect(within(first).getByText('INC-147')).toBeTruthy();
    expect(await within(second).findByText('Игорь Савин')).toBeTruthy();
  });
  it('switches to resolved and all, filters by severity and by "me"', async () => {
    await openList();
    await screen.findByRole('table');
    fireEvent.click(screen.getByRole('radio', { name: 'Решённые' }));
    expect(await screen.findByText('mailer: timeout 5000 ms')).toBeTruthy();
    expect(screen.getByText('Диск / на main: 91%')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Важность'), { target: { value: 'critical' } });
    await waitFor(() => { expect(screen.queryByText('mailer: timeout 5000 ms')).toBeNull(); });
    expect(await screen.findByText('Диск / на main: 91%')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Важность'), { target: { value: 'any' } });
    fireEvent.change(screen.getByLabelText('Ведёт'), { target: { value: 'me' } });
    await waitFor(() => { expect(screen.queryByText('mailer: timeout 5000 ms')).toBeNull(); });
    expect(await screen.findByText('Диск / на main: 91%')).toBeTruthy();
    expect(screen.getByLabelText('Период')).toBeTruthy();
  });
  it('the owner column names people: you, a name, an e-mail; an id outside the list is "a member", never "former"', async () => {
    const rows = sampleIncidents(T0).map((r, i) => (i === 0 ? { ...r, status: 'acknowledged', acked_by: UNLISTED, acked_at: r.started_at } : i === 1 ? { ...r, acked_by: MEMBER.oleg } : r));
    const source = fakeOf({}, rows);
    await openList(source);
    const table = await screen.findByRole('table', { name: 'Инциденты' });
    expect(await within(table).findByText('oleg@acme.test')).toBeTruthy();
    const first = within(table).getAllByRole('row')[1] as HTMLElement;
    expect(within(first).getByText('Участник')).toBeTruthy();
    expect(within(table).queryByText(/бывший/i)).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: 'Решённые' }));
    // INC-144 was acknowledged by the signed-in member, INC-145 by nobody
    const own = (await screen.findByText('Диск / на main: 91%')).closest('tr') as HTMLElement;
    expect(within(own).getByText('Вы')).toBeTruthy();
    const nobody = screen.getByText('mailer: timeout 5000 ms').closest('tr') as HTMLElement;
    expect(within(nobody).getByText('не назначен')).toBeTruthy();
    expect(source.calls.members).toHaveLength(1);
  });
  it('the members are kept: the screen opened again does not read them again', async () => {
    const source = fakeOf();
    function Again() {
      const [n, setN] = useState(0);
      return (
        <>
          <button type="button" onClick={() => { setN(n + 1); }}>again</button>
          <IncidentsView key={n} source={source} />
        </>
      );
    }
    await mount(<Again />, OWNER, manualClock());
    const before = await screen.findByText('Игорь Савин');
    expect(source.calls.members).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'again' }));
    // a new screen: the old row is gone and the name is shown again, from the kept members
    await waitFor(() => { expect(before.isConnected).toBe(false); });
    expect(await screen.findByText('Игорь Савин')).toBeTruthy();
    expect(source.calls.members).toHaveLength(1);
  });
  it('the members failed with a 5xx: owners are "a member", the list still shows', async () => {
    const rows = sampleIncidents(T0).map((r, i) => (i === 0 ? { ...r, status: 'acknowledged', acked_by: UNLISTED, acked_at: r.started_at } : r));
    const source = fakeOf({ fail: (call) => (call === 'members' ? new ApiError({ code: 'internal', status: 500, message: 'down' }) : null) }, rows);
    await openList(source);
    const table = await screen.findByRole('table', { name: 'Инциденты' });
    // one more try for a 5xx, then the words stay neutral
    await waitFor(() => { expect(source.calls.members.length).toBeGreaterThanOrEqual(1); });
    await waitFor(() => { expect(within(table).getAllByText('Участник')).toHaveLength(2); });
    expect(within(table).queryByText('Игорь Савин')).toBeNull();
  });
  it('a 403 of the members is final: asked once, not again when the screen opens again', async () => {
    const source = fakeOf({ fail: (call) => (call === 'members' ? new ApiError({ code: 'env_scope_denied', status: 403, message: 'no' }) : null) });
    function Again() {
      const [n, setN] = useState(0);
      return (
        <>
          <button type="button" onClick={() => { setN(n + 1); }}>again</button>
          <IncidentsView key={n} source={source} />
        </>
      );
    }
    const app = await mount(<Again />, OWNER, manualClock());
    const table = await screen.findByRole('table', { name: 'Инциденты' });
    await waitFor(() => { expect(within(table).getAllByText('Участник')).toHaveLength(1); });
    expect(source.calls.members).toHaveLength(1);
    // the refusal never goes stale (not only for the 5 minutes of a list): read the staleTime as wired
    const members = app.app.queryClient.getQueryCache().getAll().find((q) => q.queryKey[3] === 'incident-members' && q.observers.length > 0);
    const stale = members?.observers[0]?.options.staleTime;
    expect(typeof stale === 'function' && members !== undefined ? stale(members) : stale).toBe(Number.POSITIVE_INFINITY);
    fireEvent.click(screen.getByRole('button', { name: 'again' }));
    await waitFor(() => { expect(table.isConnected).toBe(false); });
    const again = await screen.findByRole('table', { name: 'Инциденты' });
    await waitFor(() => { expect(within(again).getAllByText('Участник')).toHaveLength(1); });
    expect(source.calls.members).toHaveLength(1);
  });
  it('a limited member: the company-wide members are not asked, owners are "a member"', async () => {
    const source = fakeOf();
    await openList(source, { role: 'engineer', unrestricted: false });
    const table = await screen.findByRole('table', { name: 'Инциденты' });
    await waitFor(() => { expect(within(table).getAllByText('Участник')).toHaveLength(1); });
    expect(source.calls.members).toHaveLength(0);
  });
  it('in English an owner outside the list is "A member"', async () => {
    const rows = sampleIncidents(T0).map((r, i) => (i === 0 ? { ...r, status: 'acknowledged', acked_by: UNLISTED, acked_at: r.started_at } : r));
    await openList(fakeOf({}, rows), { role: 'owner', locale: 'en' });
    expect(await screen.findByText('Игорь Савин')).toBeTruthy();
    expect(screen.getByText('A member')).toBeTruthy();
  });
  it('an empty list says so and stays quiet', async () => {
    await openList(createFakeIncidentsSource([], { now: () => T0 }));
    expect(await screen.findByRole('heading', { name: 'Открытых инцидентов нет' })).toBeTruthy();
    expect(screen.queryByRole('table')).toBeNull();
  });
  describe('X7: nothing open', () => {
    const DAY = 86_400_000;
    const MIN = 60_000;
    /** Only resolved incidents: the newest START is not the latest resolution (the list is sorted by start). */
    function resolvedOnly(): IncidentDetailRecord[] {
      const [a, b] = sampleIncidents(T0).filter((r) => r.status === 'resolved');
      if (a === undefined || b === undefined) throw new Error('fixture');
      return [
        { ...a, started_at: new Date(T0 - 3 * DAY).toISOString(), resolved_at: new Date(T0 - 2 * DAY).toISOString() },
        { ...b, started_at: new Date(T0 - 5 * DAY).toISOString(), resolved_at: new Date(T0 - 5 * DAY + 22 * MIN).toISOString() },
      ];
    }
    const relRu = (days: number) => new Intl.RelativeTimeFormat('ru', { numeric: 'auto' }).format(-days, 'day');
    const emptyOf = async (name: string) => {
      const section = (await screen.findByRole('heading', { level: 2, name })).closest('section');
      if (section === null) throw new Error('no empty state');
      return section;
    };

    it('says "all works", when and how fast the last incident was resolved, and its one step opens the history', async () => {
      const source = fakeOf({}, resolvedOnly());
      await openList(source, VIEWER);
      const empty = await emptyOf('Открытых инцидентов нет');
      expect(empty.textContent).toContain('Всё работает.');
      await waitFor(() => { expect(empty.textContent).toContain(`Последний инцидент закрыт ${relRu(2)} за 1 д 0 ч.`); });
      // a resolved-view page was asked only because nothing was open
      expect(source.calls.lists.some((r) => r.view === 'resolved')).toBe(true);
      fireEvent.click(within(empty).getByRole('button', { name: 'История инцидентов' }));
      expect(await screen.findByRole('table', { name: 'Инциденты' })).toBeTruthy();
      expect(screen.getByRole('radio', { name: 'Решённые' })).toHaveProperty('checked', true);
    });

    it('the latest RESOLUTION wins over the latest start, and a broken or future time is not a candidate', async () => {
      const rows = resolvedOnly();
      const [a, b] = rows;
      if (a === undefined || b === undefined) throw new Error('fixture');
      // `a` started later (first in the list) but was resolved 2 days ago; `late` started earlier and was resolved yesterday after 3 days
      const late = { ...b, started_at: new Date(T0 - 4 * DAY).toISOString(), resolved_at: new Date(T0 - DAY).toISOString() };
      const broken = { ...a, id: uuid(501), number: 501, resolved_at: 'nonsense' };
      const future = { ...a, id: uuid(502), number: 502, resolved_at: new Date(T0 + DAY).toISOString() };
      await openList(fakeOf({}, [a, late, broken, future]));
      const empty = await emptyOf('Открытых инцидентов нет');
      await waitFor(() => { expect(empty.textContent).toContain(`Последний инцидент закрыт ${relRu(1)} за 3 д 0 ч.`); });
    });

    it('nothing resolved in the period: only "all works", no invented line', async () => {
      const source = fakeOf({}, []);
      await openList(source);
      const empty = await emptyOf('Открытых инцидентов нет');
      await waitFor(() => { expect(source.calls.lists.some((r) => r.view === 'resolved')).toBe(true); });
      expect(empty.textContent).toContain('Всё работает.');
      expect(empty.textContent).not.toContain('Последний инцидент');
    });

    it('a filter that hides everything is not X7 and asks nothing more', async () => {
      const source = fakeOf({}, resolvedOnly());
      await openList(source);
      await emptyOf('Открытых инцидентов нет');
      fireEvent.change(screen.getByRole('combobox', { name: 'Ведёт' }), { target: { value: 'me' } });
      const before = source.calls.lists.filter((r) => r.view === 'resolved').length;
      expect(await screen.findByText('Измените фильтры или период.')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'История инцидентов' })).toBeNull();
      expect(source.calls.lists.filter((r) => r.view === 'resolved').length).toBe(before);
    });

    it('in English', async () => {
      await openList(fakeOf({}, resolvedOnly()), { role: 'owner', locale: 'en' });
      const empty = await emptyOf('No open incidents');
      await waitFor(() => { expect(empty.textContent).toContain('The last incident was resolved 2 days ago in 1 d 0 h.'); });
      expect(within(empty).getByRole('button', { name: 'Incident history' })).toBeTruthy();
    });

    it('the list links to the analytics (I2 is in this section of the mockups, not in the menu)', async () => {
      await openList();
      expect((await screen.findByRole('link', { name: 'Аналитика' })).getAttribute('href')).toBe('/analytics');
    });
  });
  it('403 is the forbidden screen and is not retried; a refusal offers a manual retry', async () => {
    const forbidden = fakeOf({ fail: () => new ApiError({ code: 'forbidden', status: 403, message: 'no' }) });
    await openList(forbidden);
    expect(await screen.findByRole('heading', { name: 'Нет доступа' })).toBeTruthy();
    expect(forbidden.calls.lists).toHaveLength(1);
    cleanup();
    let failing = true;
    const flaky = fakeOf({ fail: () => (failing ? new ApiError({ code: 'validation_failed', status: 422, message: 'bad' }) : null) });
    await openList(flaky);
    await screen.findByRole('button', { name: 'Повторить' });
    expect(flaky.calls.lists).toHaveLength(1);
    failing = false;
    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
    expect(await screen.findByRole('table')).toBeTruthy();
  });
  it('a viewer sees the list and no create button; an engineer can create by hand', async () => {
    await openList(fakeOf(), VIEWER);
    await screen.findByRole('table');
    expect(screen.queryByRole('button', { name: 'Создать вручную' })).toBeNull();
    cleanup();
    const source = fakeOf();
    await openList(source, ENGINEER);
    fireEvent.click(await screen.findByRole('button', { name: 'Создать вручную' }));
    const dialog = await screen.findByRole('dialog', { name: 'Новый инцидент' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Создать инцидент' }));
    expect(await within(dialog).findByText('Введите название')).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText(/^Название/), { target: { value: `bad${String.fromCodePoint(0x202e)}title` } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Создать инцидент' }));
    expect(await within(dialog).findByText(/Название не подходит/)).toBeTruthy();
    expect(source.calls.writes).toHaveLength(0);
    fireEvent.change(within(dialog).getByLabelText(/^Название/), { target: { value: 'Ручной сбой' } });
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Критично' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Создать инцидент' }));
    await waitFor(() => { expect(source.calls.writes).toHaveLength(1); });
    expect(source.calls.writes[0]).toMatchObject({ call: 'create', body: { env_id: ENV_ID, service_id: null, severity: 'critical', title: 'Ручной сбой' } });
  });
});
