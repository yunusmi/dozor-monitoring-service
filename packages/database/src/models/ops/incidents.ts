import { type CreationOptional, type InferAttributes, type InferCreationAttributes, Model, type Sequelize } from 'sequelize';
import {
  bytes,
  filled,
  flag,
  id,
  integer,
  json,
  type Json,
  type JsonObject,
  jsonOrNull,
  requiredFlag,
  requiredInteger,
  text,
  textOrNull,
  texts,
  time,
  timeOrNull,
  uuid,
  uuidOrNull,
  uuidPk,
  uuids,
} from './columns.ts';
import type { SEVERITIES } from '../core/values.ts';
import type {
  ALERT_WAKES,
  ESCALATION_WAITS,
  EVENT_TYPES,
  INCIDENT_KINDS,
  INCIDENT_STATUSES,
  POSTMORTEM_STATUSES,
  PUSH_ACTIONS,
} from './values.ts';

export function defineIncident(sequelize: Sequelize) {
  /**
   * The columns of core/incidents Incident. root_check_id, root_service_id and agent_id have no foreign key: an incident outlives what it
   * is about. Q-56 (owner: A): the escalation policy is copied into the incident when it opens (core/oncall snapshotPolicy) and never
   * changes; policyId stays for display.
   */
  class Incident extends Model<InferAttributes<Incident>, InferCreationAttributes<Incident>> {
    declare orgId: string;
    declare id: CreationOptional<string>;
    /** 147 for INC-147, unique in the company. */
    declare number: number;
    declare kind: (typeof INCIDENT_KINDS)[number];
    declare envId: string;
    declare rootCheckId: CreationOptional<string | null>;
    declare rootServiceId: CreationOptional<string | null>;
    declare agentId: CreationOptional<string | null>;
    declare severity: (typeof SEVERITIES)[number];
    declare status: CreationOptional<(typeof INCIDENT_STATUSES)[number]>;
    declare title: string;
    declare startedAt: Date;
    declare ackedAt: CreationOptional<Date | null>;
    declare ackedBy: CreationOptional<string | null>;
    declare resolvedAt: CreationOptional<Date | null>;
    declare escalated: CreationOptional<boolean>;
    declare escalationLevel: CreationOptional<number>;
    declare lastNotifiedAt: CreationOptional<Date | null>;
    declare lastStepAt: CreationOptional<Date | null>;
    declare lastAlertAt: CreationOptional<Date | null>;
    declare policyId: CreationOptional<string | null>;
    declare escalateAt: CreationOptional<Date | null>;
    declare escalationWaits: CreationOptional<(typeof ESCALATION_WAITS)[number] | null>;
    declare maintenance: CreationOptional<boolean>;
    declare groupedInto: CreationOptional<string | null>;
    declare openedRoundAt: CreationOptional<Date | null>;
    declare closedRoundAt: CreationOptional<Date | null>;
    /** The copy of the escalation policy made at the opening, with the id and version of the live policy inside. */
    declare escalationPolicySnapshot: Json;
    /** core/oncall EscalationState.planBase: the global index of the first step of the current plan. */
    declare escalationPlanBase: CreationOptional<number>;
    declare aiSummary: CreationOptional<Json | null>;
  }
  Incident.init(
    {
      orgId: uuid('org_id'),
      id: id(),
      number: requiredInteger('number'),
      kind: text('kind'),
      envId: uuid('env_id'),
      rootCheckId: uuidOrNull('root_check_id'),
      rootServiceId: uuidOrNull('root_service_id'),
      agentId: uuidOrNull('agent_id'),
      severity: text('severity'),
      status: { ...text('status'), defaultValue: 'triggered' },
      title: text('title'),
      startedAt: time('started_at'),
      ackedAt: timeOrNull('acked_at'),
      ackedBy: uuidOrNull('acked_by'),
      resolvedAt: timeOrNull('resolved_at'),
      escalated: flag('escalated', false),
      escalationLevel: integer('escalation_level', 0),
      lastNotifiedAt: timeOrNull('last_notified_at'),
      lastStepAt: timeOrNull('last_step_at'),
      lastAlertAt: timeOrNull('last_alert_at'),
      policyId: uuidOrNull('policy_id'),
      escalateAt: timeOrNull('escalate_at'),
      escalationWaits: textOrNull('escalation_waits'),
      maintenance: flag('maintenance', false),
      groupedInto: uuidOrNull('grouped_into'),
      openedRoundAt: timeOrNull('opened_round_at'),
      closedRoundAt: timeOrNull('closed_round_at'),
      escalationPolicySnapshot: json('escalation_policy_snapshot'),
      escalationPlanBase: integer('escalation_plan_base', 0),
      aiSummary: jsonOrNull('ai_summary'),
    },
    { sequelize, tableName: 'incidents' },
  );
  return Incident;
}

export function defineIncidentAlert(sequelize: Sequelize) {
  class IncidentAlert extends Model<InferAttributes<IncidentAlert>, InferCreationAttributes<IncidentAlert>> {
    declare orgId: string;
    declare incidentId: string;
    declare checkId: string;
    declare firstAt: Date;
    declare lastAt: Date;
    declare count: CreationOptional<number>;
    /** Q-28: the wake of a check is owed once per incident. */
    declare wake: CreationOptional<(typeof ALERT_WAKES)[number]>;
  }
  IncidentAlert.init(
    {
      orgId: uuidPk('org_id'),
      incidentId: uuidPk('incident_id'),
      checkId: uuidPk('check_id'),
      firstAt: time('first_at'),
      lastAt: time('last_at'),
      count: integer('count', 1),
      wake: { ...text('wake'), defaultValue: 'none' },
    },
    { sequelize, tableName: 'incident_alerts' },
  );
  return IncidentAlert;
}

export function defineIncidentSnooze(sequelize: Sequelize) {
  /**
   * A snooze of one member for one incident (T-310): a new snooze replaces `until` (INSERT ... ON CONFLICT DO UPDATE), a row with
   * `until <= now()` is not snoozed. The member who leaves takes the row along.
   */
  class IncidentSnooze extends Model<InferAttributes<IncidentSnooze>, InferCreationAttributes<IncidentSnooze>> {
    declare orgId: string;
    declare incidentId: string;
    declare userId: string;
    declare until: Date;
    declare createdAt: CreationOptional<Date>;
  }
  IncidentSnooze.init(
    {
      orgId: uuidPk('org_id'),
      incidentId: uuidPk('incident_id'),
      userId: uuidPk('user_id'),
      until: time('until'),
      createdAt: filled('created_at'),
    },
    { sequelize, tableName: 'incident_snoozes' },
  );
  return IncidentSnooze;
}

export function defineIncidentEvent(sequelize: Sequelize) {
  /** Append only; `at` is the time of the database. */
  class IncidentEvent extends Model<InferAttributes<IncidentEvent>, InferCreationAttributes<IncidentEvent>> {
    declare orgId: string;
    declare id: CreationOptional<string>;
    declare incidentId: string;
    declare at: CreationOptional<Date>;
    declare type: (typeof EVENT_TYPES)[number];
    declare actorId: CreationOptional<string | null>;
    declare data: JsonObject;
  }
  IncidentEvent.init(
    {
      orgId: uuid('org_id'),
      id: id(),
      incidentId: uuid('incident_id'),
      at: filled('at'),
      type: text('type'),
      actorId: uuidOrNull('actor_id'),
      data: json('data'),
    },
    { sequelize, tableName: 'incident_events' },
  );
  return IncidentEvent;
}

export function definePostmortem(sequelize: Sequelize) {
  class Postmortem extends Model<InferAttributes<Postmortem>, InferCreationAttributes<Postmortem>> {
    declare orgId: string;
    declare id: CreationOptional<string>;
    declare incidentId: string;
    declare status: CreationOptional<(typeof POSTMORTEM_STATUSES)[number]>;
    declare body: JsonObject;
    declare tasks: readonly Json[];
    declare createdAt: CreationOptional<Date>;
    declare updatedAt: CreationOptional<Date>;
  }
  Postmortem.init(
    {
      orgId: uuid('org_id'),
      id: id(),
      incidentId: uuid('incident_id'),
      status: { ...text('status'), defaultValue: 'draft' },
      body: json('body'),
      tasks: json('tasks'),
      createdAt: filled('created_at'),
      updatedAt: filled('updated_at'),
    },
    { sequelize, tableName: 'postmortems' },
  );
  return Postmortem;
}

export function defineMaintenanceWindow(sequelize: Sequelize) {
  class MaintenanceWindow extends Model<InferAttributes<MaintenanceWindow>, InferCreationAttributes<MaintenanceWindow>> {
    declare orgId: string;
    declare id: CreationOptional<string>;
    declare title: string;
    declare startsAt: Date;
    declare endsAt: Date;
    declare serviceIds: string[];
    declare message: string;
    declare suppressAlerts: boolean;
    /** The format of a repeat rule is not fixed by the spec. */
    declare repeat: CreationOptional<string | null>;
    declare createdAt: CreationOptional<Date>;
  }
  MaintenanceWindow.init(
    {
      orgId: uuid('org_id'),
      id: id(),
      title: text('title'),
      startsAt: time('starts_at'),
      endsAt: time('ends_at'),
      serviceIds: uuids('service_ids'),
      message: text('message'),
      suppressAlerts: requiredFlag('suppress_alerts'),
      repeat: textOrNull('repeat'),
      createdAt: filled('created_at'),
    },
    { sequelize, tableName: 'maintenance_windows' },
  );
  return MaintenanceWindow;
}

export function defineAckToken(sequelize: Sequelize) {
  /** The one-time token of the buttons of a push or Telegram message, as a SHA-256 hash only. */
  class AckToken extends Model<InferAttributes<AckToken>, InferCreationAttributes<AckToken>> {
    declare orgId: string;
    declare id: CreationOptional<string>;
    declare incidentId: string;
    declare userId: string;
    declare tokenHash: Buffer;
    declare actions: (typeof PUSH_ACTIONS)[number][];
    declare expiresAt: Date;
    declare usedAt: CreationOptional<Date | null>;
    declare createdAt: CreationOptional<Date>;
  }
  AckToken.init(
    {
      orgId: uuid('org_id'),
      id: id(),
      incidentId: uuid('incident_id'),
      userId: uuid('user_id'),
      tokenHash: bytes('token_hash'),
      actions: texts('actions'),
      expiresAt: time('expires_at'),
      usedAt: timeOrNull('used_at'),
      createdAt: filled('created_at'),
    },
    { sequelize, tableName: 'ack_tokens' },
  );
  return AckToken;
}
