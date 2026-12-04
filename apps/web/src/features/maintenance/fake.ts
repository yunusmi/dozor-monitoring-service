import { ApiError } from '../../app/public';
import type { MaintenanceSource, WindowInput, WindowRow } from './source';

export interface FakeMaintenance extends MaintenanceSource {
  readonly calls: string[];
  readonly created: WindowInput[];
}

export interface FakeOptions {
  delayMs?: number;
  fail?: (action: string) => Error | null;
  truncated?: boolean;
}

export const SAMPLE_SERVICES = [
  { id: 'svc-gateway', name: 'gateway' },
  { id: 'svc-push', name: 'push-notifications' },
  { id: 'svc-user', name: 'user-notifications' },
  { id: 'svc-pg', name: 'postgresql' },
] as const;

/** Stand-in for the missing API (tests, demo mode). */
export function createFakeMaintenanceSource(initial: readonly WindowRow[], options: FakeOptions = {}): FakeMaintenance {
  let rows = [...initial];
  const calls: string[] = [];
  const created: WindowInput[] = [];
  let next = 1;
  const enter = async (action: string): Promise<void> => {
    calls.push(action);
    if (options.delayMs !== undefined) await new Promise((r) => setTimeout(r, options.delayMs));
    const failure = options.fail?.(action) ?? null;
    if (failure !== null) throw failure;
  };
  return {
    calls,
    created,
    async list() {
      await enter('list');
      return { rows, truncated: options.truncated === true };
    },
    async services() {
      await enter('services');
      return SAMPLE_SERVICES;
    },
    async create(input) {
      await enter('create');
      if (input.endsAtMs <= input.startsAtMs) throw new ApiError({ code: 'validation_failed', status: 422, message: 'x' });
      created.push(input);
      const row: WindowRow = { id: `mw-new-${String(next++)}`, ...input };
      rows = [...rows, row];
      return row;
    },
  };
}

const NOW = Date.parse('2026-12-03T12:00:00Z');
const H = 3_600_000;

/** Demo rows (the mockup of X4): one running, one planned, one past. */
export const SAMPLE_WINDOWS: readonly WindowRow[] = [
  { id: 'mw-1', title: 'Обновление API-шлюза', startsAtMs: Date.parse('2026-12-03T23:00:00Z'), endsAtMs: Date.parse('2026-12-03T23:30:00Z'), serviceIds: ['svc-gateway', 'svc-push', 'svc-user'], message: 'Возможны кратковременные ошибки push-уведомлений. Данные не пострадают.', suppressAlerts: true, repeat: null },
  { id: 'mw-2', title: 'Миграция PostgreSQL', startsAtMs: NOW - H, endsAtMs: NOW + H, serviceIds: ['svc-pg'], message: '', suppressAlerts: true, repeat: null },
  { id: 'mw-4', title: 'Замена сертификата', startsAtMs: NOW - 3 * 24 * H, endsAtMs: NOW - 3 * 24 * H + H, serviceIds: ['svc-gateway'], message: '', suppressAlerts: false, repeat: null },
  { id: 'mw-3', title: 'Профилактика кластера', startsAtMs: NOW - 9 * 24 * H, endsAtMs: NOW - 9 * 24 * H + 2 * H, serviceIds: ['svc-gateway'], message: 'Работы по расписанию.', suppressAlerts: false, repeat: 'weekly' },
];
