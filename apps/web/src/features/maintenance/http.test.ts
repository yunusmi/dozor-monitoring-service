import { CreateMaintenanceRequest, MaintenanceWindow } from '@dozor/contracts/maintenance';
import { describe, expect, it } from 'vitest';
import type { Api } from '../slo/shared';
import { createHttpMaintenanceSource, type WindowInput } from './source';

const UUID = (n: number): string => `8f4b6e2e-2f0a-4b8e-9c1a-${String(n).padStart(12, '0')}`;
const WINDOW = { id: UUID(1), title: 'T', starts_at: '2026-12-03T23:00:00Z', ends_at: '2026-12-03T23:30:00Z', service_ids: [UUID(2)], message: 'm', suppress_alerts: true, repeat: 'weekly' };
const INPUT: WindowInput = { title: 'T', startsAtMs: Date.parse(WINDOW.starts_at), endsAtMs: Date.parse(WINDOW.ends_at), serviceIds: [UUID(2)], message: 'm', suppressAlerts: true, repeat: 'weekly' };

function fakeApi(answer: unknown) {
  const calls: { method?: string | undefined; path: string; body?: unknown; query?: Record<string, unknown> | undefined; idempotencyKey?: string | undefined }[] = [];
  const request = (o: { method?: string; path: string; body?: unknown; query?: Record<string, unknown>; idempotencyKey?: string; parse: (raw: unknown) => unknown }) => {
    calls.push({ method: o.method, path: o.path, body: o.body, query: o.query, idempotencyKey: o.idempotencyKey });
    try { return Promise.resolve(o.parse(answer)); } catch (error) { return Promise.reject(error instanceof Error ? error : new Error('parse')); }
  };
  return { api: { request } as unknown as Api, calls };
}

describe('the HTTP source of X4 against the contract', () => {
  it('the body of a create passes CreateMaintenanceRequest and the answer is parsed as a MaintenanceWindow', async () => {
    const { api, calls } = fakeApi(WINDOW);
    const row = await createHttpMaintenanceSource(api).create(INPUT, 'key-123456789');
    expect(MaintenanceWindow.safeParse(WINDOW).success).toBe(true);
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/maintenance', idempotencyKey: 'key-123456789' });
    expect(CreateMaintenanceRequest.safeParse(calls[0]?.body).success).toBe(true);
    expect(row.endsAtMs).toBe(INPUT.endsAtMs);
    expect(row.repeat).toBe('weekly');
  });

  it('a window that ends before it starts is refused by the contract (the form never sends one)', () => {
    const body = { title: 'T', starts_at: WINDOW.ends_at, ends_at: WINDOW.starts_at, service_ids: [UUID(2)], message: '', suppress_alerts: true, repeat: null };
    expect(CreateMaintenanceRequest.safeParse(body).success).toBe(false);
  });

  it('an unreadable answer is an error', async () => {
    await expect(createHttpMaintenanceSource(fakeApi({ nope: 1 }).api).create(INPUT, 'key-123456789')).rejects.toThrow();
  });

  it('the list returns stored windows: what ended before the cut is dropped, a weekly window stored long ago is not', async () => {
    const stored = (n: number, ends: string, repeat: string | null) => ({ ...WINDOW, id: UUID(n), starts_at: ends.replace(/T.*/, 'T00:00:00Z'), ends_at: ends, repeat });
    const { api, calls } = fakeApi({ items: [
      stored(1, '2026-12-03T23:30:00Z', null),
      stored(2, '2026-09-01T01:00:00Z', null),
      stored(3, '2026-09-01T01:00:00Z', 'weekly'),
      stored(4, '2026-09-01T01:00:00Z', 'daily'),
      { broken: true },
    ], next_cursor: null });
    const { rows, truncated } = await createHttpMaintenanceSource(api).list(Date.parse('2026-11-03T00:00:00Z'), new AbortController().signal);
    expect(truncated).toBe(false);
    expect(rows.map((r) => r.id)).toEqual([UUID(1), UUID(3)]);
    // no `from` is sent: the server would drop the weekly one too
    expect(calls[0]?.query?.['from']).toBeUndefined();
  });

  it('reads at most 20 pages and says the list is truncated when the server has more', async () => {
    const { api, calls } = fakeApi({ items: [WINDOW], next_cursor: 'more' });
    const list = await createHttpMaintenanceSource(api).list(0, new AbortController().signal);
    expect(calls).toHaveLength(20);
    expect(list.truncated).toBe(true);
    // a list that ends exactly on the last page is not truncated
    const last = fakeApi({ items: [WINDOW], next_cursor: null });
    expect((await createHttpMaintenanceSource(last.api).list(0, new AbortController().signal)).truncated).toBe(false);
  });
});
