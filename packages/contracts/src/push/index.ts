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
  /** One-time token for the actions; works without opening the app. */
  action_token: text(512, 1),
});

export const ApnsPayload = z.object({
  aps: z.object({
    alert: z.object({ title: text(200), body: text(1000) }),
    category: z.literal(PUSH_CATEGORY),
    'interruption-level': z.enum(['critical', 'time-sensitive', 'active']),
    sound: z.union([z.string().max(100), z.object({ critical: z.literal(1), name: z.string().max(100), volume: z.number().min(0).max(1) })]).optional(),
  }),
  dozor: PushData,
});

export const FcmDataMessage = z.object({ data: PushData.extend({ channel: z.literal(ANDROID_CRITICAL_CHANNEL).optional() }) });
