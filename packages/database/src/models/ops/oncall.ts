import { type CreationOptional, type InferAttributes, type InferCreationAttributes, Model, type Sequelize } from 'sequelize';
import {
  clock,
  date,
  filled,
  flag,
  id,
  integer,
  json,
  type Json,
  jsonOrNull,
  requiredInteger,
  text,
  textOrNull,
  time,
  timeOrNull,
  uuid,
  uuidOrNull,
  uuids,
} from './columns.ts';
import type { Override, SwapRequest as CoreSwapRequest } from '@dozor/core/oncall';
import type { CHECK_KINDS, SEVERITIES } from '../core/values.ts';
import type { LAYER_KINDS, OVERRIDE_KINDS, SWAP_STATUSES } from './values.ts';

export function defineSchedule(sequelize: Sequelize) {
  class Schedule extends Model<InferAttributes<Schedule>, InferCreationAttributes<Schedule>> {
    declare orgId: string;
    declare id: CreationOptional<string>;
    declare name: string;
    declare team: CreationOptional<string | null>;
    declare timezone: string;
    /** ISO weekday, 1 = Monday .. 7 = Sunday (Q-32). */
    declare handoffDow: number;
    /** "HH:MM:SS" local. */
    declare handoffTime: string;
    /** "YYYY-MM-DD" local, the first day of the first shift; its weekday is handoffDow (Q-32). */
    declare anchorDate: string;
    /** Q-40: one person is never in both layers at once (false). For core/oncall ScheduleRules: false = 'forbid', true = 'allow'. */
    declare samePersonBothLayers: CreationOptional<boolean>;
    declare createdAt: CreationOptional<Date>;
    declare updatedAt: CreationOptional<Date>;
  }
  Schedule.init(
    {
      orgId: uuid('org_id'),
      id: id(),
      name: text('name'),
      team: textOrNull('team'),
      timezone: text('timezone'),
      handoffDow: requiredInteger('handoff_dow'),
      handoffTime: clock('handoff_time'),
      anchorDate: date('anchor_date'),
      samePersonBothLayers: flag('same_person_both_layers', false),
      createdAt: filled('created_at'),
      updatedAt: filled('updated_at'),
    },
    { sequelize, tableName: 'schedules' },
  );
  return Schedule;
}

export function defineScheduleLayer(sequelize: Sequelize) {
  class ScheduleLayer extends Model<InferAttributes<ScheduleLayer>, InferCreationAttributes<ScheduleLayer>> {
    declare orgId: string;
    declare id: CreationOptional<string>;
    declare scheduleId: string;
    declare kind: (typeof LAYER_KINDS)[number];
    declare rotationDays: number;
    /** User ids in rotation order. */
    declare members: string[];
    declare offsetDays: CreationOptional<number>;
    declare restrictions: CreationOptional<Json | null>;
  }
  ScheduleLayer.init(
    {
      orgId: uuid('org_id'),
      id: id(),
      scheduleId: uuid('schedule_id'),
      kind: text('kind'),
      rotationDays: requiredInteger('rotation_days'),
      members: uuids('members'),
      offsetDays: integer('offset_days', 0),
      restrictions: jsonOrNull('restrictions'),
    },
    { sequelize, tableName: 'schedule_layers' },
  );
  return ScheduleLayer;
}

export function defineOnCallVacation(sequelize: Sequelize) {
  class OnCallVacation extends Model<InferAttributes<OnCallVacation>, InferCreationAttributes<OnCallVacation>> {
    declare orgId: string;
    declare id: CreationOptional<string>;
    declare userId: string;
    declare startsAt: Date;
    declare endsAt: Date;
  }
  OnCallVacation.init(
    { orgId: uuid('org_id'), id: id(), userId: uuid('user_id'), startsAt: time('starts_at'), endsAt: time('ends_at') },
    { sequelize, tableName: 'oncall_vacations' },
  );
  return OnCallVacation;
}

export function defineScheduleOverride(sequelize: Sequelize) {
  class ScheduleOverride extends Model<InferAttributes<ScheduleOverride>, InferCreationAttributes<ScheduleOverride>> {
    declare orgId: string;
    declare id: CreationOptional<string>;
    declare scheduleId: string;
    declare kind: (typeof OVERRIDE_KINDS)[number];
    declare userId: string;
    declare startsAt: Date;
    declare endsAt: Date;
    /** null after the person who made it left the company. */
    declare createdBy: CreationOptional<string | null>;
    /** The id of the accepted swap request of a 'swap' override, any opaque text. */
    declare swapId: CreationOptional<string | null>;
    declare createdAt: CreationOptional<Date>;
  }
  ScheduleOverride.init(
    {
      orgId: uuid('org_id'),
      id: id(),
      scheduleId: uuid('schedule_id'),
      kind: text('kind'),
      userId: uuid('user_id'),
      startsAt: time('starts_at'),
      endsAt: time('ends_at'),
      createdBy: uuidOrNull('created_by'),
      swapId: textOrNull('swap_id'),
      createdAt: filled('created_at'),
    },
    { sequelize, tableName: 'schedule_overrides' },
  );
  return ScheduleOverride;
}

export function defineSwapRequest(sequelize: Sequelize) {
  class SwapRequest extends Model<InferAttributes<SwapRequest>, InferCreationAttributes<SwapRequest>> {
    declare orgId: string;
    declare id: CreationOptional<string>;
    declare scheduleId: string;
    declare fromUserId: string;
    declare toUserId: string;
    declare startsAt: Date;
    declare endsAt: Date;
    declare status: CreationOptional<(typeof SWAP_STATUSES)[number]>;
    declare createdAt: CreationOptional<Date>;
    declare decidedAt: CreationOptional<Date | null>;
  }
  SwapRequest.init(
    {
      orgId: uuid('org_id'),
      id: id(),
      scheduleId: uuid('schedule_id'),
      fromUserId: uuid('from_user_id'),
      toUserId: uuid('to_user_id'),
      startsAt: time('starts_at'),
      endsAt: time('ends_at'),
      status: { ...text('status'), defaultValue: 'pending' },
      createdAt: filled('created_at'),
      decidedAt: timeOrNull('decided_at'),
    },
    { sequelize, tableName: 'swap_requests' },
  );
  return SwapRequest;
}

export function defineEscalationPolicy(sequelize: Sequelize) {
  class EscalationPolicy extends Model<InferAttributes<EscalationPolicy>, InferCreationAttributes<EscalationPolicy>> {
    declare orgId: string;
    declare id: CreationOptional<string>;
    declare name: string;
    declare repeatTimes: CreationOptional<number>;
    /** The pause between two cycles in minutes, 0 to 1440 (Q-19). */
    declare repeatPauseMin: CreationOptional<number>;
    /** core/oncall Policy.version: raised by the API with every edit of the policy or its steps, in the same transaction. */
    declare version: CreationOptional<number>;
    declare createdAt: CreationOptional<Date>;
    declare updatedAt: CreationOptional<Date>;
  }
  EscalationPolicy.init(
    {
      orgId: uuid('org_id'),
      id: id(),
      name: text('name'),
      repeatTimes: integer('repeat_times', 0),
      repeatPauseMin: integer('repeat_pause_min', 15),
      version: integer('version', 1),
      createdAt: filled('created_at'),
      updatedAt: filled('updated_at'),
    },
    { sequelize, tableName: 'escalation_policies' },
  );
  return EscalationPolicy;
}

export function definePolicyStep(sequelize: Sequelize) {
  class PolicyStep extends Model<InferAttributes<PolicyStep>, InferCreationAttributes<PolicyStep>> {
    declare orgId: string;
    declare id: CreationOptional<string>;
    declare policyId: string;
    declare position: number;
    declare delayMin: number;
    /** `[{type: 'schedule', id, layer?} | {type: 'user', id} | {type: 'channel', id}]`, as the contract. */
    declare targets: Json;
  }
  PolicyStep.init(
    {
      orgId: uuid('org_id'),
      id: id(),
      policyId: uuid('policy_id'),
      position: requiredInteger('position'),
      delayMin: requiredInteger('delay_min'),
      targets: json('targets'),
    },
    { sequelize, tableName: 'policy_steps' },
  );
  return PolicyStep;
}

export function definePolicyBinding(sequelize: Sequelize) {
  class PolicyBinding extends Model<InferAttributes<PolicyBinding>, InferCreationAttributes<PolicyBinding>> {
    declare orgId: string;
    declare id: CreationOptional<string>;
    declare policyId: string;
    /** null = any. */
    declare serviceId: CreationOptional<string | null>;
    declare checkKind: CreationOptional<(typeof CHECK_KINDS)[number] | null>;
    declare severity: CreationOptional<(typeof SEVERITIES)[number] | null>;
  }
  PolicyBinding.init(
    {
      orgId: uuid('org_id'),
      id: id(),
      policyId: uuid('policy_id'),
      serviceId: uuidOrNull('service_id'),
      checkKind: textOrNull('check_kind'),
      severity: textOrNull('severity'),
    },
    { sequelize, tableName: 'policy_bindings' },
  );
  return PolicyBinding;
}

// ---- rows for core/oncall: times as integer epoch milliseconds -----------------------------------------------------------------

/** What core/oncall needs of an override row. */
export interface OverrideRow {
  readonly id: string;
  readonly kind: (typeof OVERRIDE_KINDS)[number];
  readonly createdAt: Date;
  readonly userId: string;
  readonly startsAt: Date;
  readonly endsAt: Date;
  readonly createdBy: string | null;
}

const epochMs = (value: Date, field: string): number => {
  const ms = value instanceof Date ? value.getTime() : Number.NaN;
  if (!Number.isSafeInteger(ms)) throw new RangeError(`${field} is not a valid time`);
  return ms;
};

/** core/oncall Override: integer epoch milliseconds; a missing creator is left out (the field is optional there). */
export function toCoreOverride(row: OverrideRow): Override {
  return {
    id: row.id,
    kind: row.kind,
    createdAt: epochMs(row.createdAt, 'createdAt'),
    userId: row.userId,
    startsAt: epochMs(row.startsAt, 'startsAt'),
    endsAt: epochMs(row.endsAt, 'endsAt'),
    ...(row.createdBy === null ? {} : { createdBy: row.createdBy }),
  };
}

export interface SwapRow {
  readonly id: string;
  readonly scheduleId: string;
  readonly fromUserId: string;
  readonly toUserId: string;
  readonly startsAt: Date;
  readonly endsAt: Date;
  readonly createdAt: Date;
  readonly status: (typeof SWAP_STATUSES)[number];
  readonly decidedAt: Date | null;
}

/** core/oncall SwapRequest: integer epoch milliseconds; decidedAt only when there is one. */
export function toCoreSwap(row: SwapRow): CoreSwapRequest {
  return {
    id: row.id,
    scheduleId: row.scheduleId,
    fromUserId: row.fromUserId,
    toUserId: row.toUserId,
    startsAt: epochMs(row.startsAt, 'startsAt'),
    endsAt: epochMs(row.endsAt, 'endsAt'),
    createdAt: epochMs(row.createdAt, 'createdAt'),
    status: row.status,
    ...(row.decidedAt === null ? {} : { decidedAt: epochMs(row.decidedAt, 'decidedAt') }),
  };
}
