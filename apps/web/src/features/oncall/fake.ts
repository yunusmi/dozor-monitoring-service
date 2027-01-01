import { DAY, type LayerKind } from '@dozor/core/oncall';
import { ApiError } from '../../app/public';
import { sameHandoff } from './handoff';
import { sameSettings } from './layerSettings';
import { handoffOf, settingsOf, type HandoffInput, type LayerSettingsInput, type NewScheduleInput, type OnCallSource, type OverrideInput, type OverrideRow, type PersonRow, type ScheduleRow, type VacationItem, type CalendarEntry } from './source';

export interface FakeOnCall extends OnCallSource {
  readonly calls: string[];
  /** What the "server" holds now. */
  state(): { readonly schedules: readonly ScheduleRow[]; readonly overrides: readonly OverrideRow[] };
}

export interface FakeOptions {
  delayMs?: number;
  /** Instants for created overrides (tests inject a clock). */
  now?: () => number;
  /**
   * An error for the call of the named action ("list", "create", "people", "window", "override", "reorder", "settings", "handoff",
   * "vacations", "overrides", "deleteOverride"); null = work.
   */
  fail?: (action: string) => Error | null;
  overrides?: readonly OverrideRow[];
  /** Served by window() (the core checks) and by vacations() (the list). */
  vacations?: readonly VacationItem[];
}

/** Stand-in for the missing API (tests, demo mode). */
export function createFakeOnCallSource(schedules: readonly ScheduleRow[], people: readonly PersonRow[], options: FakeOptions = {}): FakeOnCall {
  let rows = [...schedules];
  let calendar: CalendarEntry[] = [];
  const absences = (): VacationItem[] => [...(options.vacations ?? []), ...calendar.map((row) => ({ ...row, reason: 'vacation' as const }))];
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
    async createSchedule(input: NewScheduleInput, idempotencyKey: string) {
      await enter('create');
      void idempotencyKey;
      const row: ScheduleRow = {
        id: `sch-${String(next++)}`,
        name: input.name,
        team: input.team,
        timezone: input.timezone,
        anchorDate: input.anchorDate,
        handoffDow: input.handoffDow,
        handoffTime: input.handoffTime,
        layers: input.layers.map((l) => ({ kind: l.kind, rotationDays: l.rotationDays, members: [...l.members], offsetDays: l.offsetDays, ...(l.restrictions === null ? {} : { restrictions: [...l.restrictions] }) })),
      };
      rows = [...rows, row];
      return row;
    },
    async people() {
      await enter('people');
      return people;
    },
    async window(_id, from, to) {
      await enter('window');
      return { overrides: overrides.filter((o) => o.startsAt < to && from < o.endsAt), vacations: absences().filter((v) => v.startsAt < to && from < v.endsAt), complete: true };
    },
    async createOverride(scheduleId: string, input: OverrideInput) {
      await enter('override');
      const row: OverrideRow = { id: `ov-${String(next++)}`, kind: 'manual', createdAt: now(), userId: input.userId, startsAt: input.startsAt, endsAt: input.endsAt, createdBy: 'u-you' };
      void scheduleId;
      overrides = [...overrides, row];
      return row;
    },
    async reorderMembers(scheduleId: string, kind: LayerKind, members: readonly string[], expected: readonly string[]) {
      await enter('reorder');
      // the version of the order, as the API checks it first (T-367): the stored order must be the one the client edited
      const stored = rows.find((r) => r.id === scheduleId)?.layers.find((l) => l.kind === kind)?.members;
      if (stored !== undefined && !sameOrder(stored, expected)) {
        throw new ApiError({ code: 'conflict', status: 409, message: 'the rotation order was changed meanwhile', field: 'body.expected_members' });
      }
      rows = rows.map((r) => (r.id === scheduleId ? { ...r, layers: r.layers.map((l) => (l.kind === kind ? { ...l, members: [...members] } : l)) } : r));
      const saved = rows.find((r) => r.id === scheduleId);
      if (saved === undefined) throw new Error('fake: no such schedule');
      return saved;
    },
    async updateLayerSettings(scheduleId: string, kind: LayerKind, next: LayerSettingsInput, expected: LayerSettingsInput) {
      await enter('settings');
      // the version of the settings, as the API checks it first (T-387); Q-40 and core's checks are not judged here (tests bring them
      // through `fail('settings')`)
      const layer = rows.find((r) => r.id === scheduleId)?.layers.find((l) => l.kind === kind);
      if (layer === undefined) throw new ApiError({ code: 'not_found', status: 404, message: 'no such layer', field: 'params.kind' });
      if (!sameSettings(settingsOf(layer), expected)) {
        throw new ApiError({ code: 'conflict', status: 409, message: 'the settings were changed meanwhile', field: 'body.expected' });
      }
      const restrictions = next.restrictions.map((r) => ({ ...r }));
      rows = rows.map((r) =>
        r.id === scheduleId
          ? { ...r, layers: r.layers.map((l) => (l.kind === kind ? { kind: l.kind, members: l.members, rotationDays: next.rotationDays, offsetDays: next.offsetDays, ...(restrictions.length === 0 ? {} : { restrictions }) } : l)) }
          : r,
      );
      const saved = rows.find((r) => r.id === scheduleId);
      if (saved === undefined) throw new Error('fake: no such schedule');
      return saved;
    },
    async updateHandoff(scheduleId: string, next: HandoffInput, expected: HandoffInput) {
      await enter('handoff');
      // the version of the handover, as the API checks it first (T-429). The plan of the server (an anchor whose first new handover keeps
      // the shift that holds now, turned member lists, Q-40) is not made here: the anchor moves to the nearest day of the new weekday and
      // the lists stay; tests bring the server's refusals through `fail('handoff')`
      const row = rows.find((r) => r.id === scheduleId);
      if (row === undefined) throw new ApiError({ code: 'not_found', status: 404, message: 'no such schedule' });
      if (!sameHandoff(handoffOf(row), expected)) {
        throw new ApiError({ code: 'conflict', status: 409, message: 'the handover was changed meanwhile', field: 'body.expected' });
      }
      const anchor = Date.parse(`${row.anchorDate}T00:00:00Z`) / DAY;
      const shift = ((((next.handoffDow - row.handoffDow + 3) % 7) + 7) % 7) - 3;
      const anchorDate = new Date((anchor + shift) * DAY).toISOString().slice(0, 10);
      rows = rows.map((r) => (r.id === scheduleId ? { ...r, handoffDow: next.handoffDow, handoffTime: next.handoffTime, anchorDate } : r));
      const saved = rows.find((r) => r.id === scheduleId);
      if (saved === undefined) throw new Error('fake: no such schedule');
      return saved;
    },
    async calendar(from, to) {
      await enter('calendar');
      return calendar.filter((v) => v.startsAt < to && v.endsAt > from);
    },
    async addVacation(row) {
      await enter('addVacation');
      const entry = { ...row, id: 'absence-' + String(next++) };
      calendar.push(entry);
      return entry;
    },
    async updateVacation(id, row) {
      await enter('updateVacation');
      const entry = { ...row, id };
      calendar = calendar.map((item) => item.id === id ? entry : item);
      return entry;
    },
    async removeVacation(id) {
      await enter('removeVacation');
      calendar = calendar.filter((item) => item.id !== id);
    },
    async vacations(_id, from, to) {
      await enter('vacations');
      return absences().filter((v) => v.startsAt < to && from < v.endsAt);
    },
    async overrides(_id, from, to) {
      await enter('overrides');
      return overrides.filter((o) => o.startsAt < to && from < o.endsAt).sort((a, b) => a.startsAt - b.startsAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    },
    // As the API: 404 for one that is gone (also a second delete), 409 invalid_state for one that has ended. Q-40 and the limit of the
    // server are not judged here; tests bring them through `fail('deleteOverride')`.
    async deleteOverride(_id: string, overrideId: string) {
      await enter('deleteOverride');
      const target = overrides.find((o) => o.id === overrideId);
      if (target === undefined) throw new ApiError({ code: 'not_found', status: 404, message: 'no such override' });
      if (!(target.endsAt > now())) throw new ApiError({ code: 'invalid_state', status: 409, message: 'the override has ended', field: 'params.override_id' });
      overrides = overrides.filter((o) => o.id !== overrideId);
    },
  };
}

const sameOrder = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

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
