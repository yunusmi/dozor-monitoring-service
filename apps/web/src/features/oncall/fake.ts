import type { LayerKind } from '@dozor/core/oncall';
import type { OnCallSource, OverrideInput, OverrideRow, PersonRow, ScheduleRow, VacationRow } from './source';

export interface FakeOnCall extends OnCallSource {
  readonly calls: string[];
  /** What the "server" holds now. */
  state(): { readonly schedules: readonly ScheduleRow[]; readonly overrides: readonly OverrideRow[] };
}

export interface FakeOptions {
  delayMs?: number;
  /** Instants for created overrides (tests inject a clock). */
  now?: () => number;
  /** An error for the call of the named action ("list", "people", "window", "override", "reorder"); null = work. */
  fail?: (action: string) => Error | null;
  overrides?: readonly OverrideRow[];
  vacations?: readonly VacationRow[];
}

/** Stand-in for the missing API (tests, demo mode). */
export function createFakeOnCallSource(schedules: readonly ScheduleRow[], people: readonly PersonRow[], options: FakeOptions = {}): FakeOnCall {
  let rows = [...schedules];
  let overrides = [...(options.overrides ?? [])];
  const calls: string[] = [];
  let next = 1;
  const now = options.now ?? Date.now;
  const enter = async (action: string): Promise<void> => {
    calls.push(action);
    if (options.delayMs !== undefined) await new Promise((r) => setTimeout(r, options.delayMs));
    const failure = options.fail?.(action) ?? null;
    if (failure !== null) throw failure;
  };
  return {
    calls,
    state: () => ({ schedules: rows, overrides }),
    async list() {
      await enter('list');
      return rows;
    },
    async people() {
      await enter('people');
      return people;
    },
    async window(_id, from, to) {
      await enter('window');
      return { overrides: overrides.filter((o) => o.startsAt < to && from < o.endsAt), vacations: (options.vacations ?? []).filter((v) => v.startsAt < to && from < v.endsAt), complete: true };
    },
    async createOverride(scheduleId: string, input: OverrideInput) {
      await enter('override');
      const row: OverrideRow = { id: `ov-${String(next++)}`, kind: 'manual', createdAt: now(), userId: input.userId, startsAt: input.startsAt, endsAt: input.endsAt, createdBy: 'u-you' };
      void scheduleId;
      overrides = [...overrides, row];
      return row;
    },
    async reorderMembers(scheduleId: string, kind: LayerKind, members: readonly string[]) {
      await enter('reorder');
      rows = rows.map((r) => (r.id === scheduleId ? { ...r, layers: r.layers.map((l) => (l.kind === kind ? { ...l, members } : l)) } : r));
    },
  };
}

export const SAMPLE_PEOPLE: readonly PersonRow[] = [
  { id: 'u-anna', name: 'Аня Ковалёва' },
  { id: 'u-you', name: 'Вы' },
  { id: 'u-igor', name: 'Игорь Савин' },
  { id: 'u-mark', name: 'Марк Лебедев' },
];

/** The mockup of R1: Backend, weekly, Friday 10:00, Europe/Moscow, the reserve lags a week. The first shift (Friday) is the anchor. */
export const SAMPLE_SCHEDULES: readonly ScheduleRow[] = [
  {
    id: 'sch-backend',
    name: 'Backend · основное',
    team: 'Backend',
    timezone: 'Europe/Moscow',
    anchorDate: '2026-11-27',
    handoffDow: 5,
    handoffTime: '10:00',
    layers: [
      { kind: 'primary', rotationDays: 7, members: ['u-anna', 'u-you', 'u-igor', 'u-mark'], offsetDays: 0, restrictions: [{ type: 'critical_only', from: '00:00', to: '08:00' }] },
      { kind: 'secondary', rotationDays: 7, members: ['u-anna', 'u-you', 'u-igor', 'u-mark'], offsetDays: 7 },
    ],
  },
];
