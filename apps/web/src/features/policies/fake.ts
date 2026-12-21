import { buildPlan } from '@dozor/core/oncall';
import { ApiError } from '../../app/public';
import type { Directory, PolicyRow, PolicyWrite } from './model';
import type { PoliciesSource } from './source';

export interface FakePolicies extends PoliciesSource {
  readonly calls: string[];
  /** What the "server" got in the last create or update. */
  readonly writes: PolicyWrite[];
  /** The Idempotency-Key of every create, also of a failed one. */
  readonly keys: string[];
}

export interface FakeOptions {
  delayMs?: number;
  /** An error for the named action ("list", "directory", "create", "update", "simulate"); null = work. */
  fail?: (action: string) => Error | null;
  /** Shifts every simulated time (ms): a test of a server that disagrees. */
  skewMs?: number;
}

/** Stand-in for the missing API (tests, demo mode). Its simulate plans with the engine's `buildPlan`, as the server does. */
export function createFakePoliciesSource(initial: readonly PolicyRow[], directory: Directory, options: FakeOptions = {}): FakePolicies {
  let rows = [...initial];
  const calls: string[] = [];
  const writes: PolicyWrite[] = [];
  const keys: string[] = [];
  let next = 1;
  const enter = async (action: string): Promise<void> => {
    calls.push(action);
    if (options.delayMs !== undefined) await new Promise((r) => setTimeout(r, options.delayMs));
    const failure = options.fail?.(action) ?? null;
    if (failure !== null) throw failure;
  };
  return {
    calls,
    writes,
    keys,
    async list() {
      await enter('list');
      return rows;
    },
    async directory() {
      await enter('directory');
      return directory;
    },
    async create(input, idempotencyKey) {
      keys.push(idempotencyKey);
      await enter('create');
      if (rows.some((r) => r.name === input.name)) throw new ApiError({ code: 'conflict', status: 409, message: 'conflict' });
      writes.push(input);
      const row: PolicyRow = { id: `pol-${String(next++)}`, version: 1, ...input, editable: true };
      rows = [...rows, row];
      return row;
    },
    async update(id, input) {
      await enter('update');
      const old = rows.find((r) => r.id === id);
      if (old === undefined) throw new ApiError({ code: 'not_found', status: 404, message: 'not found' });
      if (rows.some((r) => r.id !== id && r.name === input.name)) throw new ApiError({ code: 'conflict', status: 409, message: 'conflict' });
      writes.push(input);
      const row: PolicyRow = { ...old, ...input, version: old.version + 1 };
      rows = rows.map((r) => (r.id === id ? row : r));
      return row;
    },
    async simulate(id, startAt) {
      await enter('simulate');
      const row = rows.find((r) => r.id === id);
      if (row === undefined) throw new ApiError({ code: 'not_found', status: 404, message: 'not found' });
      const plan = buildPlan({ id, version: row.version, repeatTimes: row.repeatTimes, levels: row.levels }, startAt, { repeatPauseMin: row.repeatPauseMin });
      return plan.map((s) => ({ at: s.at + (options.skewMs ?? 0), targets: s.targets }));
    },
  };
}


/** Demo data: the people and the schedule of the mockup (R2). */
export const SAMPLE_DIRECTORY: Directory = {
  people: [
    { id: 'u-anya', name: 'Аня К.', role: 'owner' },
    { id: 'u-igor', name: 'Игорь С.', role: 'admin' },
    { id: 'u-mark', name: 'Марк Л.', role: 'engineer' },
    { id: 'u-lena', name: 'Лена В.', role: 'engineer' },
  ],
  channels: [
    { id: 'ch-tg', name: 'Telegram · backend-alerts', type: 'telegram', enabled: true },
    { id: 'ch-push', name: 'Push', type: 'push', enabled: true },
    { id: 'ch-mail', name: 'Email · oncall@padelapp.club', type: 'email', enabled: true },
    { id: 'ch-hook', name: 'Webhook · pagerbridge', type: 'webhook', enabled: false },
  ],
  schedules: [
    {
      id: 'sch-backend',
      name: 'Backend on-call',
      schedule: {
        id: 'sch-backend',
        timezone: 'Europe/Moscow',
        handoffDow: 1,
        handoffTime: '10:00',
        anchorDate: '2026-11-30',
        rules: { samePersonBothLayers: 'forbid' },
        layers: [
          { kind: 'primary', rotationDays: 7, members: ['u-anya', 'u-igor'], offsetDays: 0 },
          { kind: 'secondary', rotationDays: 7, members: ['u-mark', 'u-lena'], offsetDays: 0 },
        ],
        overrides: [],
        vacations: [],
      },
    },
    {
      id: 'sch-mobile',
      name: 'Mobile on-call',
      schedule: {
        id: 'sch-mobile',
        timezone: 'Europe/Moscow',
        handoffDow: 1,
        handoffTime: '10:00',
        anchorDate: '2026-11-30',
        rules: { samePersonBothLayers: 'forbid' },
        layers: [{ kind: 'primary', rotationDays: 7, members: ['u-mark', 'u-lena'], offsetDays: 0 }],
        overrides: [],
        vacations: [],
      },
    },
  ],
  services: [
    { id: 'svc-auth', name: 'auth' },
    { id: 'svc-gateway', name: 'gateway' },
    { id: 'svc-postgres', name: 'postgresql' },
    { id: 'svc-rabbit', name: 'rabbitmq' },
  ],
};

export const SAMPLE_POLICIES: readonly PolicyRow[] = [
  {
    id: 'pol-critical',
    version: 3,
    name: 'Backend · критичные',
    repeatTimes: 2,
    repeatPauseMin: 15,
    levels: [
      { delayMin: 5, targets: [{ type: 'schedule', scheduleId: 'sch-backend', layer: 'primary' }, { type: 'channel', channelId: 'ch-push' }, { type: 'channel', channelId: 'ch-tg' }] },
      { delayMin: 10, targets: [{ type: 'schedule', scheduleId: 'sch-backend', layer: 'secondary' }, { type: 'channel', channelId: 'ch-push' }] },
      { delayMin: 0, targets: [{ type: 'user', userId: 'u-igor' }, { type: 'channel', channelId: 'ch-mail' }] },
    ],
    bindings: [
      { serviceId: null, checkKind: null, severity: 'critical' },
      { serviceId: 'svc-gateway', checkKind: 'http', severity: null },
    ],
    editable: true,
  },
  {
    id: 'pol-warning',
    version: 1,
    name: 'Warning · рабочее время',
    repeatTimes: 0,
    repeatPauseMin: 15,
    levels: [{ delayMin: 0, targets: [{ type: 'channel', channelId: 'ch-tg' }] }],
    bindings: [{ serviceId: null, checkKind: null, severity: 'warning' }],
    editable: true,
  },
];
