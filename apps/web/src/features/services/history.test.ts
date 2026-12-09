import { describe, expect, it } from 'vitest';
import { collectHistory, cutPct, mergeHistory, secondsBetween, type HistoryBatch } from './logic';
import { historyDays } from './fake';
import { createHttpServicesSource, HISTORY_PAGE_LIMIT, parseHistory, type HistoryItem, type HistoryPage } from './source';

const ID = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const signal = (): AbortSignal => new AbortController().signal;

/** An answer of GET /services/{id}/history as the server sends it (snake_case, contract field names). */
function answer(over: Record<string, unknown> = {}) {
  return {
    service_id: ID(2),
    env_ids: [ID(900)],
    from: '2026-09-03T00:00:00.000Z',
    to: '2026-12-03T12:00:00.000Z',
    uptime: 99.93,
    days: [
      { date: '2026-12-02', state: 'down', uptime: 97.1, partial: false },
      { date: '2026-12-03', state: 'up', uptime: 100, partial: true },
    ],
    items: [
      { kind: 'incident', id: ID(1), at: '2026-12-03T10:00:00Z', env_id: ID(900), number: 147, title: '/health → 503', severity: 'critical', status: 'resolved', ended_at: '2026-12-03T10:14:00Z' },
      { kind: 'deploy', id: ID(2), at: '2026-12-01T10:00:00Z', env_id: ID(900), version: '1.4.2', deployed_by: 'ci', source: 'ci' },
      { kind: 'maintenance', id: ID(3), at: '2026-11-12T01:00:00Z', env_id: null, title: 'API-шлюз', ended_at: '2026-11-12T01:20:00Z' },
      { kind: 'check_change', id: ID(4), at: '2026-11-03T14:00:00Z', env_id: null, check_id: ID(5), change: 'updated', check_kind: 'http', name: 'GET /health', fields: ['timeout_ms'], actor_type: 'user' },
    ],
    next_cursor: null,
    ...over,
  };
}

const item = (n: number): HistoryItem => ({ kind: 'deploy', id: ID(n), at: '2026-12-01T10:00:00Z', envId: ID(900), version: `1.${String(n)}`, deployedBy: 'ci', source: 'ci' });

function page(items: readonly HistoryItem[], next: string | null): HistoryPage {
  return { from: '2026-09-03T00:00:00Z', to: '2026-12-03T12:00:00Z', uptime: 99.5, days: historyDays('2026-12-03'), items, next };
}

describe('parseHistory (contract services.history)', () => {
  it('reads the four kinds, the window and the cursor', () => {
    const h = parseHistory(answer({ next_cursor: 'abc' }));
    expect(h.uptime).toBe(99.93);
    expect(h.next).toBe('abc');
    expect(h.days.map((d) => [d.date, d.state, d.partial])).toEqual([['2026-12-02', 'down', false], ['2026-12-03', 'up', true]]);
    expect(h.items.map((i) => i.kind)).toEqual(['incident', 'deploy', 'maintenance', 'check_change']);
    expect(h.items[0]).toMatchObject({ number: 147, endedAt: '2026-12-03T10:14:00Z', envId: ID(900) });
    expect(h.items[3]).toMatchObject({ checkId: ID(5), change: 'updated', checkKind: 'http', name: 'GET /health', fields: ['timeout_ms'], actor: 'user' });
  });

  it('an open incident has no end; days come out oldest first', () => {
    const open = { kind: 'incident', id: ID(9), at: '2026-12-03T10:00:00Z', env_id: ID(900), number: 1, title: 'x', severity: 'critical', status: 'triggered', ended_at: null };
    const h = parseHistory(answer({ items: [open], days: [{ date: '2026-12-03', state: 'up', uptime: 100, partial: true }, { date: '2026-12-01', state: 'up', uptime: 100, partial: false }] }));
    expect(h.items[0]).toMatchObject({ kind: 'incident', endedAt: null });
    expect(h.days.map((d) => d.date)).toEqual(['2026-12-01', '2026-12-03']);
  });

  it('newer values: an unknown item kind is left out, an unknown day state is "no data", an unknown change or source stays a string', () => {
    const h = parseHistory(answer({
      days: [{ date: '2026-12-03', state: 'flaky', uptime: 50, partial: true }],
      items: [{ kind: 'alert', id: ID(7), at: '2026-12-03T10:00:00Z' }, { kind: 'deploy', id: ID(8), at: '2026-12-01T10:00:00Z', env_id: ID(1), version: '1', deployed_by: 'a', source: 'gitops' }],
    }));
    expect(h.days[0]?.state).toBe('none');
    expect(h.items).toHaveLength(1);
    expect(h.items[0]).toMatchObject({ kind: 'deploy', source: 'gitops' });
  });

  it('a percent outside 0..100 is "no data", never a healthy number', () => {
    const h = parseHistory(answer({ uptime: 120, days: [{ date: '2026-12-03', state: 'up', uptime: -1, partial: true }] }));
    expect(h.uptime).toBeNull();
    expect(h.days[0]?.uptime).toBeNull();
  });

  it('fails closed: a broken answer, a bad date, a repeated day, a time that is not one, a known item with a broken payload', () => {
    const day = (date: string) => ({ date, state: 'up', uptime: 100, partial: false });
    for (const bad of ['x', '2026-13-01', '2026-02-30', '2026-1-1', '01/02/2026', ' 2026-01-01']) {
      expect(() => parseHistory(answer({ days: [day(bad)] })), bad).toThrow(TypeError);
    }
    expect(() => parseHistory(answer({ days: [day('2026-01-01'), day('2026-01-01')] }))).toThrow(TypeError);
    expect(() => parseHistory(answer({ items: [{ kind: 'deploy', id: ID(1), at: 'later', env_id: ID(1), version: '1', deployed_by: 'a', source: 'ci' }] }))).toThrow(TypeError);
    expect(() => parseHistory(answer({ items: [{ kind: 'incident', id: ID(1), at: '2026-12-01T00:00:00Z' }] }))).toThrow(TypeError);
    expect(() => parseHistory(answer({ items: [{ kind: 'maintenance', id: ID(1), at: '2026-12-01T00:00:00Z', env_id: null, title: 'x', ended_at: 'soon' }] }))).toThrow(TypeError);
    expect(() => parseHistory(answer({ from: 'yesterday' }))).toThrow(TypeError);
    expect(() => parseHistory(answer({ uptime: Number.NaN }))).toThrow(TypeError);
    expect(() => parseHistory({ days: [], items: [] })).toThrow(TypeError);
    expect(() => parseHistory(null)).toThrow(TypeError);
    expect(() => parseHistory([])).toThrow(TypeError);
  });

  it('unbounded input is refused: more days or items than the contract allows', () => {
    const days = Array.from({ length: 402 }, (_, i) => ({ date: new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10), state: 'up', uptime: 100, partial: false }));
    expect(() => parseHistory(answer({ days }))).toThrow(TypeError);
    expect(parseHistory(answer({ days: days.slice(0, 401) })).days).toHaveLength(401);
    const items = Array.from({ length: 201 }, (_, i) => ({ kind: 'deploy', id: ID(i), at: '2026-12-01T10:00:00Z', env_id: ID(1), version: '1', deployed_by: 'a', source: 'ci' }));
    expect(() => parseHistory(answer({ items }))).toThrow(TypeError);
  });

  it('an empty cursor is the end, not a page to follow', () => {
    expect(parseHistory(answer({ next_cursor: '' })).next).toBeNull();
  });
});

describe('collectHistory: keyset paging with short pages', () => {
  it('follows the cursor through short and empty pages until it has enough items', async () => {
    const pages: Record<string, HistoryPage> = {
      first: page([item(1)], 'c2'),
      c2: page([], 'c3'),
      c3: page([item(2), item(3)], 'c4'),
      c4: page([item(4)], null),
    };
    const asked: (string | null)[] = [];
    const batch = await collectHistory((cursor) => { asked.push(cursor); return Promise.resolve(pages[cursor ?? 'first'] ?? page([], null)); }, null, signal(), { want: 3, maxRequests: 10 });
    expect(asked).toEqual([null, 'c2', 'c3']);
    expect(batch.items.map((i) => i.id)).toEqual([ID(1), ID(2), ID(3)]);
    expect(batch.next).toBe('c4');
    expect(batch.uptime).toBe(99.5);
    expect(batch.days).toHaveLength(91);
  });

  it('stops at the end of the window even with fewer items', async () => {
    const batch = await collectHistory(() => Promise.resolve(page([item(1)], null)), null, signal(), { want: 20, maxRequests: 5 });
    expect(batch.items).toHaveLength(1);
    expect(batch.next).toBeNull();
  });

  it('caps the requests of one batch and keeps the cursor for "show more"', async () => {
    let n = 0;
    const batch = await collectHistory(() => { n += 1; return Promise.resolve(page([], `c${String(n)}`)); }, null, signal(), { want: 20, maxRequests: 4 });
    expect(n).toBe(4);
    expect(batch.items).toHaveLength(0);
    expect(batch.next).toBe('c4');
  });

  it('exactly enough items on the first page: one request', async () => {
    let n = 0;
    const batch = await collectHistory(() => { n += 1; return Promise.resolve(page([item(1), item(2)], 'more')); }, null, signal(), { want: 2, maxRequests: 5 });
    expect(n).toBe(1);
    expect(batch.next).toBe('more');
  });

  it('a cursor the server repeats (also the one it started from) is an error, not a loop', async () => {
    await expect(collectHistory(() => Promise.resolve(page([], 'same')), null, signal(), { want: 5, maxRequests: 50 })).rejects.toThrow(TypeError);
    await expect(collectHistory(() => Promise.resolve(page([], 'start')), 'start', signal(), { want: 5, maxRequests: 50 })).rejects.toThrow(TypeError);
  });

  it('a failing page fails the batch', async () => {
    await expect(collectHistory(() => Promise.reject(new Error('boom')), null, signal())).rejects.toThrow('boom');
  });

  it('mergeHistory keeps the order and drops an item read twice at the edge of two batches', () => {
    const batches: HistoryBatch[] = [
      { uptime: 1, days: [], items: [item(1), item(2)], next: 'x' },
      { uptime: 1, days: [], items: [item(2), item(3)], next: null },
    ];
    expect(mergeHistory(batches).map((i) => i.id)).toEqual([ID(1), ID(2), ID(3)]);
    // the same id of another kind is another item
    const other: HistoryItem = { kind: 'maintenance', id: ID(1), at: '2026-11-12T01:00:00Z', title: 'x', endedAt: '2026-11-12T02:00:00Z' };
    expect(mergeHistory([{ uptime: 1, days: [], items: [item(1), other], next: null }])).toHaveLength(2);
  });
});

describe('the HTTP source of the history', () => {
  it('asks GET /services/{id}/history with limit, cursor and env only when set', async () => {
    const seen: { path: string; query?: Record<string, unknown> }[] = [];
    const api = {
      request: (o: { path: string; query?: Record<string, unknown>; parse: (r: unknown) => unknown }) => {
        seen.push({ path: o.path, ...(o.query === undefined ? {} : { query: o.query }) });
        return Promise.resolve(o.parse(answer()));
      },
      newIdempotencyKey: () => 'k'.repeat(16),
    };
    const http = createHttpServicesSource(api as never);
    await http.history('a/b', null, null, signal());
    await http.history('s1', 'e1', 'cur', signal());
    expect(seen).toEqual([
      { path: '/services/a%2Fb/history', query: { limit: HISTORY_PAGE_LIMIT } },
      { path: '/services/s1/history', query: { limit: HISTORY_PAGE_LIMIT, cursor: 'cur', env: 'e1' } },
    ]);
  });
});

describe('helpers', () => {
  it('durations and percents: never negative, never rounded up to 100', () => {
    expect(secondsBetween('2026-12-03T10:00:00Z', '2026-12-03T10:14:00Z')).toBe(840);
    expect(secondsBetween('2026-12-03T10:00:00Z', '2026-12-03T10:00:00Z')).toBe(0);
    expect(secondsBetween('2026-12-03T10:14:00Z', '2026-12-03T10:00:00Z')).toBeNull();
    expect(secondsBetween('later', '2026-12-03T10:00:00Z')).toBeNull();
    expect(cutPct(99.996)).toBe(99.99);
    expect(cutPct(100)).toBe(100);
    expect(cutPct(150)).toBe(100);
  });
});
