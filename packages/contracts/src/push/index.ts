// Push payloads (APNs, FCM) built by the notifier and read by the mobile apps. They are not HTTP responses; the apps
// call `POST /incidents/{id}/ack` (and escalate, snooze) with `action_token` as the Bearer token.
import { z } from 'zod';
import { Severity, Timestamp, Uuid, text } from '../common/index.ts';

export const PUSH_ACTIONS = ['ACK', 'ESCALATE', 'SNOOZE'] as const;
export const PushAction = z.enum(PUSH_ACTIONS);
/** The APNs notification category that carries the three actions. */
export const PUSH_CATEGORY = 'INCIDENT';
export const ANDROID_CRITICAL_CHANNEL = 'critical';

/** Custom data of the push. FCM data messages carry strings only, so every value is a string. */
export const PushData = z.object({
  incident_id: Uuid,
  number: z.string().regex(/^[1-9]\d{0,9}$/),
  severity: Severity,
  title: text(300),
  env_id: Uuid,
  /** When the incident escalates (drives the iOS Live Activity); absent when there is no pending level. */
  escalate_at: Timestamp.optional(),
  /** One-time token for the actions; works without opening the app. Absent on a recovery or a resolved incident (nothing to act on). */
  action_token: text(512, 1).optional(),
  /**
   * The user id of the person paged (T-314). The app compares it with the signed-in account and refuses a page addressed to another one
   * (T-317). Optional only for pushes sent before T-314: the notifier always sets it, an app treats a page without it as not its own.
   */
  recipient: Uuid.optional(),
  /**
   * The id of the company the page belongs to (T-415), never its name. An app that acts on the page with its session (not the action
   * token) sends it as `X-Dozor-Org`, so a page of another company than the one chosen in the app is acted on in its own company.
   * Optional for pushes sent before T-415 and for older apps (additive): an app without it uses the company chosen in it.
   */
  org_id: Uuid.optional(),
  /**
   * The `escalation_level` of the incident as of this page (T-312), a decimal string as every value here. Sent only together with
   * `action_token` and only when the notifier knows the level of the page exactly (never a later one). The app sends it as
   * `expect_level` of `POST /incidents/{id}/escalate` without a GET first; absent, the app reads the incident as before. At most six
   * digits (below 1 000 000, what the iOS parser reads); a higher level is not sent, the app then reads the incident.
   */
  escalation_level: z.string().max(6).regex(/^(0|[1-9]\d{0,5})$/).optional(),
});

export const ApnsPayload = z.object({
  aps: z.object({
    alert: z.object({ title: text(200), body: text(1000) }),
    /** Absent without an action token (a recovery, a resolved incident): there are no actions to show. */
    category: z.literal(PUSH_CATEGORY).optional(),
    /** Groups the notifications of one incident. */
    'thread-id': z.string().max(64).optional(),
    'interruption-level': z.enum(['critical', 'time-sensitive', 'active']),
    sound: z.union([z.string().max(100), z.object({ critical: z.literal(1), name: z.string().max(100), volume: z.number().min(0).max(1) })]).optional(),
  }),
  /** Absent for a round_invalid page: it has no incident. */
  dozor: PushData.optional(),
});

export const FcmDataMessage = z.object({
  data: PushData.extend({
    /** The four incident fields are absent in a page without an incident (round_invalid): `severity`, `event` and the alert text remain. */
    incident_id: PushData.shape.incident_id.optional(),
    number: PushData.shape.number.optional(),
    title: PushData.shape.title.optional(),
    env_id: PushData.shape.env_id.optional(),
    channel: z.literal(ANDROID_CRITICAL_CHANNEL).optional(),
    /** The event of the message (incident_opened, recovery, ...). */
    event: z.string().max(32).optional(),
    /** The text the app shows itself (an FCM data message has no alert). */
    alert_title: text(200).optional(),
    alert_body: text(1000).optional(),
  }),
});
