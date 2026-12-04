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

  it('the list asks from a time and keeps only readable windows', async () => {
    const { api, calls } = fakeApi({ items: [WINDOW, { broken: true }], next_cursor: null });
    const rows = await createHttpMaintenanceSource(api).list(Date.parse('2026-11-03T00:00:00Z'), new AbortController().signal);
    expect(rows).toHaveLength(1);
    expect(calls[0]?.query?.['from']).toBe('2026-11-03T00:00:00.000Z');
  });
});
