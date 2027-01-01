// Reading and writing the on-call tables of T-023 (schedules, schedule_layers, schedule_overrides, swap_requests, escalation_policies,
// policy_steps, policy_bindings) and the outbox. They have no model in ApiModels, so these are raw statements in the scope of the request
// (sql-guard of @dozor/database); the tables of core (services, environments) go through their models. Every statement runs in the
// transaction of the request with app.org_id, and says `org_id = $1` again although RLS filters as well.
//
// Locks: writers of one schedule (an override and its deletion, the accept of a swap, a new rotation order, new layer settings, a new
// handover) are serialised by FOR NO KEY UPDATE on the
// schedule row; a policy change by FOR NO KEY UPDATE on the policy row; the count of schedules or policies before a create by FOR NO KEY
// UPDATE on the company row (as agents and incident numbers do). Never FOR UPDATE: the request's own foreign-key inserts take KEY SHARE.
import { MAX_VACATIONS } from '@dozor/core/oncall';
import type { TenantScope } from '@dozor/database/client';
import type { ApiModels } from '../../app/index.ts';

export type Tenant = TenantScope<ApiModels>;
type Row = Readonly<Record<string, unknown>>;

export class StoredDataError extends Error {
  override readonly name = 'StoredDataError';
}

export interface LayerRecord {
  readonly id: string;
  readonly kind: 'primary' | 'secondary';
  readonly rotationDays: number;
  readonly members: readonly string[];
  readonly offsetDays: number;
  /** The jsonb column as stored: a list of `{type: 'critical_only', from, to}` when written by this API, null for none. */
  readonly restrictions: unknown;
}

export interface ScheduleRecord {
  readonly id: string;
  readonly name: string;
  readonly team: string | null;
  readonly timezone: string;
  readonly handoffDow: number;
  /** "HH:MM:SS" (the time column as text). */
  readonly handoffTime: string;
  /** "YYYY-MM-DD" (the date column as text, never a Date of the process zone). */
  readonly anchorDate: string;
  readonly samePersonBothLayers: boolean;
  readonly createdAt: Date;
  /** primary before secondary. */
  readonly layers: readonly LayerRecord[];
}

export interface NewLayer {
  readonly id: string;
  readonly kind: 'primary' | 'secondary';
  readonly rotationDays: number;
  readonly members: readonly string[];
  readonly offsetDays: number;
  readonly restrictions: readonly Readonly<Record<string, string>>[] | null;
}

/** What `PUT .../layers/{kind}/settings` writes (T-387). */
export interface LayerSettings {
  readonly rotationDays: number;
  readonly offsetDays: number;
  readonly restrictions: readonly Readonly<Record<string, string>>[] | null;
}

/** What `PATCH /schedules/{id}` writes (T-429): the handover and the anchor moved with it (on the same weekday, the CHECK of the table). */
export interface ScheduleHandoff {
  readonly handoffDow: number;
  /** "HH:MM". */
  readonly handoffTime: string;
  readonly anchorDate: string;
}

export interface NewSchedule {
  readonly id: string;
  readonly name: string;
  readonly team: string | null;
  readonly timezone: string;
  readonly handoffDow: number;
  /** "HH:MM". */
  readonly handoffTime: string;
  readonly anchorDate: string;
  readonly layers: readonly NewLayer[];
}

export interface OverrideRecord {
  readonly id: string;
  readonly scheduleId: string;
  readonly kind: 'manual' | 'swap';
  readonly userId: string;
  readonly startsAt: Date;
  readonly endsAt: Date;
  readonly createdBy: string | null;
  readonly swapId: string | null;
  /** The time of the database at the insert: the later one wins (Q-44). */
  readonly createdAt: Date;
}

export interface NewOverride {
  readonly id: string;
  readonly scheduleId: string;
  readonly kind: 'manual' | 'swap';
  readonly userId: string;
  readonly startsAt: Date;
  readonly endsAt: Date;
  readonly createdBy: string;
  readonly swapId: string | null;
}

export const SWAP_STATUSES = ['pending', 'accepted', 'declined', 'cancelled', 'expired'] as const;
export type StoredSwapStatus = (typeof SWAP_STATUSES)[number];

export interface SwapRecord {
  readonly id: string;
  readonly scheduleId: string;
  readonly fromUserId: string;
  readonly toUserId: string;
  readonly startsAt: Date;
  readonly endsAt: Date;
  readonly status: StoredSwapStatus;
  readonly createdAt: Date;
  readonly decidedAt: Date | null;
}

export interface SwapFilter {
  readonly status?: StoredSwapStatus;
  /** incoming: the person was asked; outgoing: the person asked; both when absent. */
  readonly direction?: 'incoming' | 'outgoing';
}

export interface NewSwap {
  readonly id: string;
  readonly scheduleId: string;
  readonly fromUserId: string;
  readonly toUserId: string;
  readonly startsAt: Date;
  readonly endsAt: Date;
}

export interface StepRecord {
  readonly position: number;
  readonly delayMin: number;
  /** jsonb as stored: the contract targets `{type, id, layer?}`. */
  readonly targets: unknown;
}

export interface BindingRecord {
  readonly serviceId: string | null;
  readonly checkKind: string | null;
  readonly severity: string | null;
}

export interface PolicyHead {
  readonly name: string;
  readonly repeatTimes: number;
  readonly repeatPauseMin: number;
  readonly version: number;
}

export interface PolicyRecord extends PolicyHead {
  readonly id: string;
  readonly createdAt: Date;
  /** In position order. */
  readonly steps: readonly StepRecord[];
  readonly bindings: readonly BindingRecord[];
}

export interface NewStep {
  readonly delayMin: number;
  /** The contract targets, stored as they are. */
  readonly targets: readonly unknown[];
}

/** A row of the outbox (kind notify) for the notifier; see swaps.ts for the payload. */
export type OutboxPayload = Readonly<Record<string, unknown>>;

export type Lock = 'none' | 'no_key_update';

export interface VacationRecord {
  readonly id: string;
  readonly userId: string;
  readonly startsAt: number;
  readonly endsAt: number;
}

/** core MAX_VACATIONS: a calendar read never brings more than core takes for one schedule. */
export const VACATIONS_READ_LIMIT = MAX_VACATIONS;

function readVacation(row: Row): VacationRecord {
  const table = 'oncall_vacations';
  return { id: str(row, 'id', table), userId: str(row, 'user_id', table), startsAt: date(row, 'starts_at', table).getTime(), endsAt: date(row, 'ends_at', table).getTime() };
}

export interface OnCallStore {
  /** FOR NO KEY UPDATE on the company row: creations of one company one after another (the counts below). */
  lockCompany(t: Tenant): Promise<void>;
  countSchedules(t: Tenant): Promise<number>;
  /** Oldest first, at most `limit`. */
  listSchedules(t: Tenant, limit: number): Promise<ScheduleRecord[]>;
  findSchedule(t: Tenant, id: string, lock: Lock): Promise<ScheduleRecord | null>;
  insertSchedule(t: Tenant, s: NewSchedule): Promise<void>;
  updateLayerMembers(t: Tenant, layerId: string, members: readonly string[]): Promise<void>;
  /** The settings of one layer (T-387); restrictions null for none. */
  updateLayerSettings(t: Tenant, layerId: string, settings: LayerSettings): Promise<void>;
  /** The handover day, time and anchor of a schedule (T-429), in one statement. */
  updateHandoff(t: Tenant, scheduleId: string, handoff: ScheduleHandoff): Promise<void>;
  /**
   * Company vacations (T-263) intersecting [from, to), whole (not clipped), in chronological order, at most VACATIONS_READ_LIMIT. A write
   * refuses a vacation with MAX_CALENDAR_VACATIONS others within 731 days of it, so a window of at most 731 days never reaches the limit.
   */
  vacationsIn(t: Tenant, from: number, to: number): Promise<VacationRecord[]>;
  /** One vacation, locked for a change (FOR NO KEY UPDATE) or a deletion (FOR UPDATE); null when there is none. */
  lockVacation(t: Tenant, id: string, lock: 'change' | 'delete'): Promise<VacationRecord | null>;
  /** FOR KEY SHARE on the membership a vacation row references (backend.md): false when the person is not a member of the company. */
  shareMember(t: Tenant, userId: string): Promise<boolean>;
  saveVacation(t: Tenant, row: VacationRecord, create: boolean): Promise<void>;
  deleteVacation(t: Tenant, id: string): Promise<void>;
  /** The schedules whose layers or overrides name one of `users` (their timelines change with a vacation of them). */
  affectedSchedules(t: Tenant, users: string[]): Promise<string[]>;
  /** Overrides of the schedule that touch [from, to), newest first (created_at DESC, id: the order of the worker), at most `limit`. */
  overridesIn(t: Tenant, scheduleId: string, from: Date, to: Date, limit: number): Promise<OverrideRecord[]>;
  /** Overrides of the schedule that end after `at`. */
  countOverridesEndingAfter(t: Tenant, scheduleId: string, at: Date): Promise<number>;
  insertOverride(t: Tenant, o: NewOverride): Promise<OverrideRecord>;
  /** One override of the schedule; null when there is none (also of another schedule or company). */
  findOverride(t: Tenant, scheduleId: string, id: string): Promise<OverrideRecord | null>;
  /** Deletes one override of the schedule; false when there was none to delete. */
  deleteOverride(t: Tenant, scheduleId: string, id: string): Promise<boolean>;
  /** The ids among `userIds` that are members of the company. */
  membersAmong(t: Tenant, userIds: readonly string[]): Promise<Set<string>>;
  /** Owners, then admins, of every environment (no environment scope), at most `limit`. */
  unlimitedAdmins(t: Tenant, limit: number): Promise<string[]>;
  companyEnvIds(t: Tenant): Promise<string[]>;
  /** Pending requests of the schedule whose shift has not started at `now` and that touch [from, to). */
  pendingSwaps(t: Tenant, scheduleId: string, now: Date, from: Date, to: Date): Promise<SwapRecord[]>;
  countPendingSwaps(t: Tenant, scheduleId: string, now: Date): Promise<number>;
  insertSwap(t: Tenant, s: NewSwap): Promise<SwapRecord>;
  findSwap(t: Tenant, id: string, lock: Lock): Promise<SwapRecord | null>;
  /** pending -> accepted; null when the row is not pending any more. */
  acceptSwap(t: Tenant, id: string, decidedAt: Date): Promise<SwapRecord | null>;
  /** pending -> declined or cancelled; null when the row is not pending any more. */
  closeSwap(t: Tenant, id: string, status: 'declined' | 'cancelled', decidedAt: Date): Promise<SwapRecord | null>;
  /**
   * Requests of the company where `userId` asked (outgoing) or was asked (incoming), newest first (created_at DESC, id DESC), after
   * `cursor` when given, at most `limit`.
   */
  swapsOfPerson(t: Tenant, userId: string, filter: SwapFilter, cursor: { readonly at: Date; readonly id: string } | undefined, limit: number): Promise<SwapRecord[]>;
  insertOutbox(t: Tenant, payload: OutboxPayload): Promise<void>;
  countPolicies(t: Tenant): Promise<number>;
  /** Oldest first, at most `limit`. */
  listPolicies(t: Tenant, limit: number): Promise<PolicyRecord[]>;
  findPolicy(t: Tenant, id: string, lock: Lock): Promise<PolicyRecord | null>;
  insertPolicy(t: Tenant, id: string, head: PolicyHead, steps: readonly NewStep[], bindings: readonly BindingRecord[]): Promise<void>;
  /** Writes the head; replaces the steps and the bindings that are given (null: kept). */
  updatePolicy(t: Tenant, id: string, head: PolicyHead, steps: readonly NewStep[] | null, bindings: readonly BindingRecord[] | null): Promise<void>;
  /** The ids among `ids` that are notification channels of the company. */
  channelsAmong(t: Tenant, ids: readonly string[]): Promise<Set<string>>;
  /** Schedules among `ids` with the kinds of their layers. */
  scheduleKinds(t: Tenant, ids: readonly string[]): Promise<Map<string, Set<'primary' | 'secondary'>>>;
  /** Schedules among `ids`, with their layers. */
  schedulesAmong(t: Tenant, ids: readonly string[]): Promise<ScheduleRecord[]>;
  /** Overrides of the schedules among `ids` that touch [from, to), newest first, at most `limit` of EACH schedule. */
  overridesOfSchedules(t: Tenant, ids: readonly string[], from: Date, to: Date, limit: number): Promise<OverrideRecord[]>;
  /** The ids among `ids` that are services of the company. */
  servicesAmong(t: Tenant, ids: readonly string[]): Promise<Set<string>>;
  /** Environments of each service; a service without any is missing from the map. */
  serviceEnvIds(t: Tenant, serviceIds: readonly string[]): Promise<Map<string, string[]>>;
}

// ---- reading rows: a row of an unexpected shape is a defect of the server (500), never guessed at ---------------------------------

const str = (row: Row, key: string, table: string): string => {
  const v = row[key];
  if (typeof v !== 'string') throw new StoredDataError(`${table}.${key}: not text`);
  return v;
};
const strOrNull = (row: Row, key: string, table: string): string | null => (row[key] === null ? null : str(row, key, table));
const int = (row: Row, key: string, table: string): number => {
  const v = row[key];
  if (typeof v !== 'number' || !Number.isSafeInteger(v)) throw new StoredDataError(`${table}.${key}: not an integer`);
  return v;
};
const date = (row: Row, key: string, table: string): Date => {
  const v = row[key];
  if (!(v instanceof Date) || !Number.isFinite(v.getTime())) throw new StoredDataError(`${table}.${key}: not a time`);
  return v;
};
const dateOrNull = (row: Row, key: string, table: string): Date | null => (row[key] === null ? null : date(row, key, table));
const bool = (row: Row, key: string, table: string): boolean => {
  const v = row[key];
  if (typeof v !== 'boolean') throw new StoredDataError(`${table}.${key}: not a boolean`);
  return v;
};
const ids = (row: Row, key: string, table: string): string[] => {
  const v = row[key];
  if (!Array.isArray(v) || !v.every((x): x is string => typeof x === 'string')) throw new StoredDataError(`${table}.${key}: not a list of ids`);
  return v;
};
/** count(*)::text */
const count = (rows: readonly Row[]): number => {
  const n = Number(rows[0]?.['n']);
  if (!Number.isSafeInteger(n) || n < 0) throw new StoredDataError('a count of an unexpected shape');
  return n;
};

function layerOf(row: Row): LayerRecord & { readonly scheduleId: string } {
  const kind = row['kind'];
  if (kind !== 'primary' && kind !== 'secondary') throw new StoredDataError('schedule_layers.kind: unknown');
  return {
    id: str(row, 'id', 'schedule_layers'),
    scheduleId: str(row, 'schedule_id', 'schedule_layers'),
    kind,
    rotationDays: int(row, 'rotation_days', 'schedule_layers'),
    members: ids(row, 'members', 'schedule_layers'),
    offsetDays: int(row, 'offset_days', 'schedule_layers'),
    restrictions: row['restrictions'] ?? null,
  };
}

function scheduleOf(row: Row, layers: readonly (LayerRecord & { readonly scheduleId: string })[]): ScheduleRecord {
  const id = str(row, 'id', 'schedules');
  return {
    id,
    name: str(row, 'name', 'schedules'),
    team: strOrNull(row, 'team', 'schedules'),
    timezone: str(row, 'timezone', 'schedules'),
    handoffDow: int(row, 'handoff_dow', 'schedules'),
    handoffTime: str(row, 'handoff_time', 'schedules'),
    anchorDate: str(row, 'anchor_date', 'schedules'),
    samePersonBothLayers: bool(row, 'same_person_both_layers', 'schedules'),
    createdAt: date(row, 'created_at', 'schedules'),
    layers: layers
      .filter((l) => l.scheduleId === id)
      .map((l) => ({ id: l.id, kind: l.kind, rotationDays: l.rotationDays, members: l.members, offsetDays: l.offsetDays, restrictions: l.restrictions })),
  };
}

function overrideOf(row: Row): OverrideRecord {
  const kind = row['kind'];
  if (kind !== 'manual' && kind !== 'swap') throw new StoredDataError('schedule_overrides.kind: unknown');
  return {
    id: str(row, 'id', 'schedule_overrides'),
    scheduleId: str(row, 'schedule_id', 'schedule_overrides'),
    kind,
    userId: str(row, 'user_id', 'schedule_overrides'),
    startsAt: date(row, 'starts_at', 'schedule_overrides'),
    endsAt: date(row, 'ends_at', 'schedule_overrides'),
    createdBy: strOrNull(row, 'created_by', 'schedule_overrides'),
    swapId: strOrNull(row, 'swap_id', 'schedule_overrides'),
    createdAt: date(row, 'created_at', 'schedule_overrides'),
  };
}

function swapOf(row: Row): SwapRecord {
  const status = row['status'];
  if (!SWAP_STATUSES.some((s) => s === status)) throw new StoredDataError('swap_requests.status: unknown');
  return {
    id: str(row, 'id', 'swap_requests'),
    scheduleId: str(row, 'schedule_id', 'swap_requests'),
    fromUserId: str(row, 'from_user_id', 'swap_requests'),
    toUserId: str(row, 'to_user_id', 'swap_requests'),
    startsAt: date(row, 'starts_at', 'swap_requests'),
    endsAt: date(row, 'ends_at', 'swap_requests'),
    status: status as StoredSwapStatus,
    createdAt: date(row, 'created_at', 'swap_requests'),
    decidedAt: dateOrNull(row, 'decided_at', 'swap_requests'),
  };
}

const SCHEDULE_COLUMNS =
  'id, name, team, timezone, handoff_dow, handoff_time::text AS handoff_time, anchor_date::text AS anchor_date, same_person_both_layers, created_at';
const LAYER_COLUMNS = 'id, schedule_id, kind, rotation_days, members, offset_days, restrictions';
const OVERRIDE_COLUMNS = 'id, schedule_id, kind, user_id, starts_at, ends_at, created_by, swap_id, created_at';
const SWAP_COLUMNS = 'id, schedule_id, from_user_id, to_user_id, starts_at, ends_at, status, created_at, decided_at';
const POLICY_COLUMNS = 'id, name, repeat_times, repeat_pause_min, version, created_at';
const lockClause = (lock: Lock): string => (lock === 'no_key_update' ? ' FOR NO KEY UPDATE' : '');

async function layersOf(t: Tenant, scheduleIds: readonly string[]): Promise<(LayerRecord & { readonly scheduleId: string })[]> {
  if (scheduleIds.length === 0) return [];
  const rows = await t.query(`SELECT ${LAYER_COLUMNS} FROM schedule_layers WHERE org_id = $1 AND schedule_id = ANY ($2::uuid[]) ORDER BY schedule_id, kind, id`, [
    t.orgId,
    [...scheduleIds],
  ]);
  return rows.map(layerOf);
}

async function policiesWithParts(t: Tenant, heads: readonly Row[]): Promise<PolicyRecord[]> {
  if (heads.length === 0) return [];
  const policyIds = heads.map((h) => str(h, 'id', 'escalation_policies'));
  const steps = await t.query('SELECT policy_id, position, delay_min, targets FROM policy_steps WHERE org_id = $1 AND policy_id = ANY ($2::uuid[]) ORDER BY policy_id, position', [
    t.orgId,
    policyIds,
  ]);
  const bindings = await t.query(
    'SELECT policy_id, service_id, check_kind, severity FROM policy_bindings WHERE org_id = $1 AND policy_id = ANY ($2::uuid[]) ORDER BY policy_id, id',
    [t.orgId, policyIds],
  );
  return heads.map((h) => {
    const id = str(h, 'id', 'escalation_policies');
    return {
      id,
      name: str(h, 'name', 'escalation_policies'),
      repeatTimes: int(h, 'repeat_times', 'escalation_policies'),
      repeatPauseMin: int(h, 'repeat_pause_min', 'escalation_policies'),
      version: int(h, 'version', 'escalation_policies'),
      createdAt: date(h, 'created_at', 'escalation_policies'),
      steps: steps
        .filter((s) => s['policy_id'] === id)
        .map((s) => ({ position: int(s, 'position', 'policy_steps'), delayMin: int(s, 'delay_min', 'policy_steps'), targets: s['targets'] })),
      bindings: bindings
        .filter((b) => b['policy_id'] === id)
        .map((b) => ({
          serviceId: strOrNull(b, 'service_id', 'policy_bindings'),
          checkKind: strOrNull(b, 'check_kind', 'policy_bindings'),
          severity: strOrNull(b, 'severity', 'policy_bindings'),
        })),
    };
  });
}

async function insertSteps(t: Tenant, policyId: string, steps: readonly NewStep[], newId: () => string): Promise<void> {
  if (steps.length === 0) return;
  // Set-returning functions of one select list run in step, so the arrays are zipped by position.
  await t.query(
    `INSERT INTO policy_steps (org_id, id, policy_id, position, delay_min, targets)
     SELECT $1::uuid, unnest($2::uuid[]), $3::uuid, unnest($4::integer[]), unnest($5::integer[]), unnest($6::jsonb[])`,
    [t.orgId, steps.map(() => newId()), policyId, steps.map((_, i) => i), steps.map((s) => s.delayMin), steps.map((s) => JSON.stringify(s.targets))],
  );
}

async function insertBindings(t: Tenant, policyId: string, bindings: readonly BindingRecord[], newId: () => string): Promise<void> {
  if (bindings.length === 0) return;
  await t.query(
    `INSERT INTO policy_bindings (org_id, id, policy_id, service_id, check_kind, severity)
     SELECT $1::uuid, unnest($2::uuid[]), $3::uuid, unnest($4::uuid[]), unnest($5::text[]), unnest($6::text[])`,
    [t.orgId, bindings.map(() => newId()), policyId, bindings.map((b) => b.serviceId), bindings.map((b) => b.checkKind), bindings.map((b) => b.severity)],
  );
}

/** The SQL store. `newId` makes the ids of steps and bindings (uuidv7 in the API). */
export function sqlOnCallStore(newId: () => string): OnCallStore {
  return {
    async lockCompany(t) {
      await t.query('SELECT 1 AS locked FROM orgs WHERE id = $1 FOR NO KEY UPDATE', [t.orgId]);
    },

    async countSchedules(t) {
      return count(await t.query('SELECT count(*)::text AS n FROM schedules WHERE org_id = $1', [t.orgId]));
    },

    async listSchedules(t, limit) {
      const heads = await t.query(`SELECT ${SCHEDULE_COLUMNS} FROM schedules WHERE org_id = $1 ORDER BY created_at, id LIMIT $2`, [t.orgId, limit]);
      const layers = await layersOf(t, heads.map((h) => str(h, 'id', 'schedules')));
      return heads.map((h) => scheduleOf(h, layers));
    },

    async findSchedule(t, id, lock) {
      const [head] = await t.query(`SELECT ${SCHEDULE_COLUMNS} FROM schedules WHERE org_id = $1 AND id = $2${lockClause(lock)}`, [t.orgId, id]);
      if (head === undefined) return null;
      return scheduleOf(head, await layersOf(t, [id]));
    },

    async insertSchedule(t, s) {
      await t.query(
        `INSERT INTO schedules (org_id, id, name, team, timezone, handoff_dow, handoff_time, anchor_date)
         VALUES ($1, $2, $3, $4, $5, $6, $7::time, $8::date)`,
        [t.orgId, s.id, s.name, s.team, s.timezone, s.handoffDow, s.handoffTime, s.anchorDate],
      );
      for (const l of s.layers) {
        await t.query(
          `INSERT INTO schedule_layers (org_id, id, schedule_id, kind, rotation_days, members, offset_days, restrictions)
           VALUES ($1, $2, $3, $4, $5, $6::uuid[], $7, $8::jsonb)`,
          [t.orgId, l.id, s.id, l.kind, l.rotationDays, [...l.members], l.offsetDays, l.restrictions === null ? null : JSON.stringify(l.restrictions)],
        );
      }
    },

    async updateLayerMembers(t, layerId, members) {
      const rows = await t.query('UPDATE schedule_layers SET members = $3::uuid[] WHERE org_id = $1 AND id = $2 RETURNING id', [t.orgId, layerId, [...members]]);
      if (rows.length !== 1) throw new StoredDataError('schedule_layers: the layer of a locked schedule is gone');
    },

    async updateLayerSettings(t, layerId, s) {
      const rows = await t.query(
        'UPDATE schedule_layers SET rotation_days = $3, offset_days = $4, restrictions = $5::jsonb WHERE org_id = $1 AND id = $2 RETURNING id',
        [t.orgId, layerId, s.rotationDays, s.offsetDays, s.restrictions === null ? null : JSON.stringify(s.restrictions)],
      );
      if (rows.length !== 1) throw new StoredDataError('schedule_layers: the layer of a locked schedule is gone');
    },

    async updateHandoff(t, scheduleId, h) {
      const rows = await t.query(
        'UPDATE schedules SET handoff_dow = $3, handoff_time = $4::time, anchor_date = $5::date WHERE org_id = $1 AND id = $2 RETURNING id',
        [t.orgId, scheduleId, h.handoffDow, h.handoffTime, h.anchorDate],
      );
      if (rows.length !== 1) throw new StoredDataError('schedules: the locked row is gone');
    },

    async vacationsIn(t, from, to) {
      const rows = await t.query(
        'SELECT id, user_id, starts_at, ends_at FROM oncall_vacations WHERE org_id = $1 AND starts_at < $3 AND ends_at > $2 ORDER BY starts_at, id LIMIT $4',
        [t.orgId, new Date(from), new Date(to), VACATIONS_READ_LIMIT],
      );
      return rows.map(readVacation);
    },

    async lockVacation(t, id, lock) {
      // FOR UPDATE only for the row that is deleted (backend.md); a change keeps the key and takes NO KEY UPDATE.
      const mode = lock === 'delete' ? 'FOR UPDATE' : 'FOR NO KEY UPDATE';
      const rows = await t.query(`SELECT id, user_id, starts_at, ends_at FROM oncall_vacations WHERE org_id = $1 AND id = $2 ${mode}`, [t.orgId, id]);
      return rows[0] ? readVacation(rows[0]) : null;
    },

    async shareMember(t, userId) {
      const rows = await t.query('SELECT user_id FROM memberships WHERE org_id = $1 AND user_id = $2 FOR KEY SHARE', [t.orgId, userId]);
      return rows.length === 1;
    },

    async saveVacation(t, row, create) {
      const args = [t.orgId, row.id, row.userId, new Date(row.startsAt), new Date(row.endsAt)];
      if (create) {
        await t.query('INSERT INTO oncall_vacations (org_id, id, user_id, starts_at, ends_at) VALUES ($1, $2, $3, $4, $5)', args);
      } else {
        await t.query('UPDATE oncall_vacations SET user_id = $3, starts_at = $4, ends_at = $5 WHERE org_id = $1 AND id = $2', args);
      }
    },

    async deleteVacation(t, id) {
      await t.query('DELETE FROM oncall_vacations WHERE org_id = $1 AND id = $2', [t.orgId, id]);
    },

    async affectedSchedules(t, users) {
      const rows = await t.query(
        `SELECT schedule_id FROM schedule_layers WHERE org_id = $1 AND members && $2::uuid[]
         UNION SELECT schedule_id FROM schedule_overrides WHERE org_id = $1 AND user_id = ANY ($2::uuid[])`,
        [t.orgId, users],
      );
      return rows.map((row) => str(row, 'schedule_id', 'schedule_layers'));
    },

    async overridesIn(t, scheduleId, from, to, limit) {
      const rows = await t.query(
        `SELECT ${OVERRIDE_COLUMNS} FROM schedule_overrides
          WHERE org_id = $1 AND schedule_id = $2 AND ends_at > $3 AND starts_at < $4
          ORDER BY created_at DESC, id LIMIT $5`,
        [t.orgId, scheduleId, from, to, limit],
      );
      return rows.map(overrideOf);
    },

    async countOverridesEndingAfter(t, scheduleId, at) {
      return count(await t.query('SELECT count(*)::text AS n FROM schedule_overrides WHERE org_id = $1 AND schedule_id = $2 AND ends_at > $3', [t.orgId, scheduleId, at]));
    },

    async insertOverride(t, o) {
      const [row] = await t.query(
        `INSERT INTO schedule_overrides (org_id, id, schedule_id, kind, user_id, starts_at, ends_at, created_by, swap_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING ${OVERRIDE_COLUMNS}`,
        [t.orgId, o.id, o.scheduleId, o.kind, o.userId, o.startsAt, o.endsAt, o.createdBy, o.swapId],
      );
      if (row === undefined) throw new StoredDataError('schedule_overrides: the insert returned nothing');
      return overrideOf(row);
    },

    async findOverride(t, scheduleId, id) {
      const [row] = await t.query(`SELECT ${OVERRIDE_COLUMNS} FROM schedule_overrides WHERE org_id = $1 AND schedule_id = $2 AND id = $3`, [t.orgId, scheduleId, id]);
      return row === undefined ? null : overrideOf(row);
    },

    async deleteOverride(t, scheduleId, id) {
      const rows = await t.query('DELETE FROM schedule_overrides WHERE org_id = $1 AND schedule_id = $2 AND id = $3 RETURNING id', [t.orgId, scheduleId, id]);
      return rows.length === 1;
    },

    async membersAmong(t, userIds) {
      if (userIds.length === 0) return new Set();
      const rows = await t.query('SELECT user_id FROM memberships WHERE org_id = $1 AND user_id = ANY ($2::uuid[])', [t.orgId, [...new Set(userIds)]]);
      return new Set(rows.map((r) => str(r, 'user_id', 'memberships')));
    },

    async unlimitedAdmins(t, limit) {
      const rows = await t.query(
        `SELECT user_id FROM memberships WHERE org_id = $1 AND role IN ('owner', 'admin') AND scope_kind = 'all'
          ORDER BY role = 'owner' DESC, user_id LIMIT $2`,
        [t.orgId, limit],
      );
      return rows.map((r) => str(r, 'user_id', 'memberships'));
    },

    // The live environments only (Q-65, T-238): an archived one grants nothing, so a member scoped to it sees none of its bindings.
    async companyEnvIds(t) {
      const rows = await t.models.Environment.findAll({ attributes: ['id'], where: { archivedAt: null }, transaction: t.transaction });
      return rows.map((row) => row.id);
    },

    async pendingSwaps(t, scheduleId, now, from, to) {
      const rows = await t.query(
        `SELECT ${SWAP_COLUMNS} FROM swap_requests
          WHERE org_id = $1 AND schedule_id = $2 AND status = 'pending' AND starts_at >= $3 AND ends_at > $4 AND starts_at < $5
          ORDER BY starts_at, id`,
        [t.orgId, scheduleId, now, from, to],
      );
      return rows.map(swapOf);
    },

    async countPendingSwaps(t, scheduleId, now) {
      return count(
        await t.query("SELECT count(*)::text AS n FROM swap_requests WHERE org_id = $1 AND schedule_id = $2 AND status = 'pending' AND starts_at >= $3", [
          t.orgId,
          scheduleId,
          now,
        ]),
      );
    },

    async insertSwap(t, s) {
      const [row] = await t.query(
        `INSERT INTO swap_requests (org_id, id, schedule_id, from_user_id, to_user_id, starts_at, ends_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${SWAP_COLUMNS}`,
        [t.orgId, s.id, s.scheduleId, s.fromUserId, s.toUserId, s.startsAt, s.endsAt],
      );
      if (row === undefined) throw new StoredDataError('swap_requests: the insert returned nothing');
      return swapOf(row);
    },

    async findSwap(t, id, lock) {
      const [row] = await t.query(`SELECT ${SWAP_COLUMNS} FROM swap_requests WHERE org_id = $1 AND id = $2${lockClause(lock)}`, [t.orgId, id]);
      return row === undefined ? null : swapOf(row);
    },

    async acceptSwap(t, id, decidedAt) {
      const [row] = await t.query(
        `UPDATE swap_requests SET status = 'accepted', decided_at = $3 WHERE org_id = $1 AND id = $2 AND status = 'pending' RETURNING ${SWAP_COLUMNS}`,
        [t.orgId, id, decidedAt],
      );
      return row === undefined ? null : swapOf(row);
    },

    async closeSwap(t, id, status, decidedAt) {
      const [row] = await t.query(
        `UPDATE swap_requests SET status = $3, decided_at = $4 WHERE org_id = $1 AND id = $2 AND status = 'pending' RETURNING ${SWAP_COLUMNS}`,
        [t.orgId, id, status, decidedAt],
      );
      return row === undefined ? null : swapOf(row);
    },

    async swapsOfPerson(t, userId, filter, cursor, limit) {
      const params: unknown[] = [t.orgId, userId];
      const at = (value: unknown): string => {
        params.push(value);
        return `$${String(params.length)}`;
      };
      // Each side alone uses its index (org_id, from_user_id) or (org_id, to_user_id).
      const who = filter.direction === 'incoming' ? 'to_user_id = $2' : filter.direction === 'outgoing' ? 'from_user_id = $2' : '(from_user_id = $2 OR to_user_id = $2)';
      const where = [`org_id = $1`, who];
      if (filter.status !== undefined) where.push(`status = ${at(filter.status)}`);
      if (cursor !== undefined) where.push(`(created_at, id) < (${at(cursor.at)}::timestamptz, ${at(cursor.id)}::uuid)`);
      const rows = await t.query(`SELECT ${SWAP_COLUMNS} FROM swap_requests WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT ${at(limit)}`, params);
      return rows.map(swapOf);
    },

    async insertOutbox(t, payload) {
      await t.query("INSERT INTO outbox (org_id, kind, payload) VALUES ($1, 'notify', $2::jsonb)", [t.orgId, JSON.stringify(payload)]);
    },

    async countPolicies(t) {
      return count(await t.query('SELECT count(*)::text AS n FROM escalation_policies WHERE org_id = $1', [t.orgId]));
    },

    async listPolicies(t, limit) {
      const heads = await t.query(`SELECT ${POLICY_COLUMNS} FROM escalation_policies WHERE org_id = $1 ORDER BY created_at, id LIMIT $2`, [t.orgId, limit]);
      return policiesWithParts(t, heads);
    },

    async findPolicy(t, id, lock) {
      const heads = await t.query(`SELECT ${POLICY_COLUMNS} FROM escalation_policies WHERE org_id = $1 AND id = $2${lockClause(lock)}`, [t.orgId, id]);
      return (await policiesWithParts(t, heads))[0] ?? null;
    },

    async insertPolicy(t, id, head, steps, bindings) {
      await t.query('INSERT INTO escalation_policies (org_id, id, name, repeat_times, repeat_pause_min, version) VALUES ($1, $2, $3, $4, $5, $6)', [
        t.orgId,
        id,
        head.name,
        head.repeatTimes,
        head.repeatPauseMin,
        head.version,
      ]);
      await insertSteps(t, id, steps, newId);
      await insertBindings(t, id, bindings, newId);
    },

    async updatePolicy(t, id, head, steps, bindings) {
      const rows = await t.query(
        'UPDATE escalation_policies SET name = $3, repeat_times = $4, repeat_pause_min = $5, version = $6 WHERE org_id = $1 AND id = $2 RETURNING id',
        [t.orgId, id, head.name, head.repeatTimes, head.repeatPauseMin, head.version],
      );
      if (rows.length !== 1) throw new StoredDataError('escalation_policies: the locked row is gone');
      if (steps !== null) {
        await t.query('DELETE FROM policy_steps WHERE org_id = $1 AND policy_id = $2', [t.orgId, id]);
        await insertSteps(t, id, steps, newId);
      }
      if (bindings !== null) {
        await t.query('DELETE FROM policy_bindings WHERE org_id = $1 AND policy_id = $2', [t.orgId, id]);
        await insertBindings(t, id, bindings, newId);
      }
    },

    async channelsAmong(t, channelIds) {
      if (channelIds.length === 0) return new Set();
      const rows = await t.query('SELECT id FROM notification_channels WHERE org_id = $1 AND id = ANY ($2::uuid[])', [t.orgId, [...new Set(channelIds)]]);
      return new Set(rows.map((r) => str(r, 'id', 'notification_channels')));
    },

    async scheduleKinds(t, scheduleIds) {
      const out = new Map<string, Set<'primary' | 'secondary'>>();
      if (scheduleIds.length === 0) return out;
      const wanted = [...new Set(scheduleIds)];
      const heads = await t.query('SELECT id FROM schedules WHERE org_id = $1 AND id = ANY ($2::uuid[])', [t.orgId, wanted]);
      for (const h of heads) out.set(str(h, 'id', 'schedules'), new Set());
      for (const layer of await layersOf(t, [...out.keys()])) out.get(layer.scheduleId)?.add(layer.kind);
      return out;
    },

    async schedulesAmong(t, scheduleIds) {
      if (scheduleIds.length === 0) return [];
      const heads = await t.query(`SELECT ${SCHEDULE_COLUMNS} FROM schedules WHERE org_id = $1 AND id = ANY ($2::uuid[]) ORDER BY id`, [t.orgId, [...new Set(scheduleIds)]]);
      const layers = await layersOf(t, heads.map((h) => str(h, 'id', 'schedules')));
      return heads.map((h) => scheduleOf(h, layers));
    },

    async overridesOfSchedules(t, scheduleIds, from, to, limit) {
      if (scheduleIds.length === 0) return [];
      // The newest `limit` of each schedule (the order of the worker), never `limit` shared by all of them.
      const rows = await t.query(
        `SELECT ${OVERRIDE_COLUMNS} FROM (
           SELECT ${OVERRIDE_COLUMNS}, row_number() OVER (PARTITION BY schedule_id ORDER BY created_at DESC, id) AS newest
             FROM schedule_overrides
            WHERE org_id = $1 AND schedule_id = ANY ($2::uuid[]) AND ends_at > $3 AND starts_at < $4
         ) AS ranked
          WHERE newest <= $5
          ORDER BY schedule_id, created_at DESC, id`,
        [t.orgId, [...new Set(scheduleIds)], from, to, limit],
      );
      return rows.map(overrideOf);
    },

    async servicesAmong(t, serviceIds) {
      if (serviceIds.length === 0) return new Set();
      const rows = await t.models.Service.findAll({ where: { id: [...new Set(serviceIds)] }, attributes: ['id'], transaction: t.transaction });
      return new Set(rows.map((row) => row.id));
    },

    async serviceEnvIds(t, serviceIds) {
      const map = new Map<string, string[]>();
      if (serviceIds.length === 0) return map;
      const rows = await t.models.ServiceEnv.findAll({ where: { serviceId: [...new Set(serviceIds)] }, attributes: ['serviceId', 'envId'], transaction: t.transaction });
      for (const row of rows) map.set(row.serviceId, [...(map.get(row.serviceId) ?? []), row.envId]);
      return map;
    },
  };
}
