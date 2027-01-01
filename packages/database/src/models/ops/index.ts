import type { Sequelize } from 'sequelize';
import { defineAlertRule, defineAlertRuleOverride, defineDigestSetting, defineScheduledSend } from './alerting.ts';
import { defineAgentDiscovery } from './discoveries.ts';
import {
  defineAckToken,
  defineIncident,
  defineIncidentAlert,
  defineIncidentEvent,
  defineIncidentSnooze,
  defineMaintenanceWindow,
  definePostmortem,
} from './incidents.ts';
import {
  defineDevice,
  defineDeviceClaim,
  defineIncidentPage,
  defineMessageTemplate,
  defineNotificationChannel,
  defineOutbox,
  defineRoute,
  defineUserContact,
  defineUserRule,
} from './notifications.ts';
import {
  defineEscalationPolicy,
  definePolicyBinding,
  definePolicyStep,
  defineSchedule,
  defineScheduleLayer,
  defineOnCallVacation,
  defineScheduleOverride,
  defineSwapRequest,
} from './oncall.ts';
import { defineDeploy, defineSlo, defineStatusComponent, defineStatusPage, defineStatusUpdate, defineSubscriber, defineUnsubscribeLink } from './pages.ts';
import { defineCheckDue, defineCheckResult, defineCheckRound, defineHeartbeatRun, defineRoundCursor } from './results.ts';
import { defineTelegramChatProblem, defineTelegramClaim } from './telegram.ts';

/**
 * The models of the ops area (T-023), a new set of classes per Sequelize instance. Use them next to the core ones:
 * `createAppDatabase(options, (s) => ({ ...defineCoreModels(s), ...defineOpsModels(s) }))`.
 */
export function defineOpsModels(sequelize: Sequelize) {
  return {
    CheckDue: defineCheckDue(sequelize),
    CheckRound: defineCheckRound(sequelize),
    RoundCursor: defineRoundCursor(sequelize),
    HeartbeatRun: defineHeartbeatRun(sequelize),
    CheckResult: defineCheckResult(sequelize),
    Schedule: defineSchedule(sequelize),
    ScheduleLayer: defineScheduleLayer(sequelize),
    OnCallVacation: defineOnCallVacation(sequelize),
    ScheduleOverride: defineScheduleOverride(sequelize),
    SwapRequest: defineSwapRequest(sequelize),
    EscalationPolicy: defineEscalationPolicy(sequelize),
    PolicyStep: definePolicyStep(sequelize),
    PolicyBinding: definePolicyBinding(sequelize),
    Incident: defineIncident(sequelize),
    IncidentAlert: defineIncidentAlert(sequelize),
    IncidentEvent: defineIncidentEvent(sequelize),
    Postmortem: definePostmortem(sequelize),
    MaintenanceWindow: defineMaintenanceWindow(sequelize),
    AckToken: defineAckToken(sequelize),
    NotificationChannel: defineNotificationChannel(sequelize),
    Route: defineRoute(sequelize),
    MessageTemplate: defineMessageTemplate(sequelize),
    UserContact: defineUserContact(sequelize),
    Device: defineDevice(sequelize),
    UserRule: defineUserRule(sequelize),
    Outbox: defineOutbox(sequelize),
    StatusPage: defineStatusPage(sequelize),
    StatusComponent: defineStatusComponent(sequelize),
    StatusUpdate: defineStatusUpdate(sequelize),
    Subscriber: defineSubscriber(sequelize),
    // T-270
    UnsubscribeLink: defineUnsubscribeLink(sequelize),
    Slo: defineSlo(sequelize),
    Deploy: defineDeploy(sequelize),
    // T-310
    AlertRule: defineAlertRule(sequelize),
    AlertRuleOverride: defineAlertRuleOverride(sequelize),
    DigestSetting: defineDigestSetting(sequelize),
    IncidentSnooze: defineIncidentSnooze(sequelize),
    ScheduledSend: defineScheduledSend(sequelize),
    // T-252
    AgentDiscovery: defineAgentDiscovery(sequelize),
    // T-314
    DeviceClaim: defineDeviceClaim(sequelize),
    // T-300
    TelegramChatProblem: defineTelegramChatProblem(sequelize),
    // T-380
    IncidentPage: defineIncidentPage(sequelize),
    // T-371
    TelegramClaim: defineTelegramClaim(sequelize),
  };
}
export type OpsModels = ReturnType<typeof defineOpsModels>;

export { insertResults, MAX_RESULTS_PER_INSERT, type NewResult, resultsInsert } from './results.ts';
export { type OverrideRow, type SwapRow, toCoreOverride, toCoreSwap } from './oncall.ts';
export { toCoreOutboxMessage } from './notifications.ts';
export { RESULT_VIEWS } from './access.ts';
export { MAX_AGENT_DISCOVERIES } from './discoveries.ts';
export * from './values.ts';
