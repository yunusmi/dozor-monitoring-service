// The bodies of one push, built from facts only (pure, no I/O). Shapes follow @dozor/contracts/push (ApnsPayload, FcmDataMessage):
//
//   APNs  aps.alert {title, body}; aps.category INCIDENT (the actions ACK, ESCALATE, SNOOZE) when the push carries an action token;
//         critical incident on a device that allows critical alerts -> interruption-level critical, sound {critical: 1, volume 1};
//         critical without that permission -> time-sensitive (it still breaks through a Focus that allows time-sensitive ones);
//         warning, recovery and notices -> active, sound "default" (a normal alert).
//         `dozor` carries the incident fields, the one-time action token and the recipient (contracts PushData). A page without an
//         incident has no `dozor`, so no recipient either: it carries no token, nothing to act on (iOS shows its alert as it is).
//   FCM   a DATA message (the app draws it, so it can use the channel `critical` with bypass DND and a full-screen intent):
//         priority HIGH for a critical incident, NORMAL otherwise; every data value is a string; the recipient in every message.
//
// The push of a recovery or of a page without an incident (round_invalid) carries no action token and no category: nothing to press.
// Both providers refuse more than 4096 bytes; the body text is shortened until the whole payload fits.
import { ANDROID_CRITICAL_CHANNEL, PUSH_CATEGORY, PushData } from '@dozor/contracts/push';

/** APNs and FCM both refuse a payload over 4 KB. */
export const MAX_PUSH_BYTES = 4096;
/** Limits of contracts ApnsPayload and PushData (in UTF-16 code units, as zod counts). */
export const ALERT_TITLE_MAX = 200;
export const ALERT_BODY_MAX = 1000;
export const INCIDENT_TITLE_MAX = 300;

export interface PushIncident {
  readonly id: string;
  readonly number: number;
  readonly severity: 'warning' | 'critical';
  readonly title: string;
  readonly envId: string;
  /** When the incident escalates next (iOS Live Activity); null when no level is pending. */
  readonly escalateAtMs: number | null;
}

export interface PushContent {
  /** The event of the delivery (warning, critical, escalation, recovery, round_invalid, escalation_invalid). */
  readonly event: string;
  readonly severity: 'warning' | 'critical';
  readonly alertTitle: string;
  readonly alertBody: string;
  /** null for a page without an incident (round_invalid). */
  readonly incident: PushIncident | null;
  /** The one-time token of the actions; null when there is nothing to act on (recovery, resolved, round_invalid). */
  readonly actionToken: string | null;
  /**
   * The user id of the person paged (contracts PushData.recipient, T-314): the app refuses a page addressed to another account (T-317).
   * Required, so every builder of a page states it (sender.ts sets the member it pages); null only where no person is known. null, or
   * anything but a user id, is left out of the push, which the app treats as "not mine" (fails closed).
   */
  readonly recipient: string | null;
}

/** The recipient when it is a user id, otherwise nothing (see PushContent.recipient). */
function recipientOf(content: PushContent): { recipient: string } | Record<string, never> {
  const value = content.recipient;
  return value !== null && PushData.shape.recipient.safeParse(value).success ? { recipient: value } : {};
}

export type InterruptionLevel = 'critical' | 'time-sensitive' | 'active';

/** Whether this push should break through Do Not Disturb: a critical incident that still asks for action. */
export function isCriticalPage(content: PushContent): boolean {
  return content.severity === 'critical' && content.actionToken !== null && content.event !== 'recovery';
}

export function interruptionLevel(content: PushContent, criticalAllowed: boolean): InterruptionLevel {
  if (!isCriticalPage(content)) return 'active';
  return criticalAllowed ? 'critical' : 'time-sensitive';
}

const UNSAFE = /[\p{Cc}\p{Cs}\p{Bidi_Control}]/gu;

/** Control and bidi characters become spaces (line ends are kept in a body); at most `max` UTF-16 units, never a split pair. */
export function clip(value: string, max: number, keepLines = false): string {
  const cleaned = keepLines ? value.split('\n').map((line) => line.replace(UNSAFE, ' ')).join('\n') : value.replace(UNSAFE, ' ');
  if (cleaned.length <= max) return cleaned;
  let out = '';
  for (const char of cleaned) {
    if (out.length + char.length > max) break;
    out += char;
  }
  return out;
}

function pushData(incident: PushIncident, token: string | null, recipient: { recipient: string } | Record<string, never>): Record<string, string> {
  return {
    ...recipient,
    incident_id: incident.id,
    number: String(incident.number),
    severity: incident.severity,
    title: clip(incident.title, INCIDENT_TITLE_MAX),
    env_id: incident.envId,
    ...(incident.escalateAtMs === null || !Number.isFinite(incident.escalateAtMs) ? {} : { escalate_at: new Date(incident.escalateAtMs).toISOString() }),
    ...(token === null ? {} : { action_token: token }),
  };
}

const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');

/** Builds with the body, shortening the body until the result fits in MAX_PUSH_BYTES (the rest is bounded well below it). */
function fitted<T>(body: string, build: (body: string) => T): T {
  let text = clip(body, ALERT_BODY_MAX, true);
  let built = build(text);
  while (bytes(built) > MAX_PUSH_BYTES && text.length > 0) {
    text = clip(text, Math.floor(text.length * 0.75), true);
    built = build(text);
  }
  return built;
}

export interface ApnsMessage {
  readonly payload: Readonly<Record<string, unknown>>;
  /** apns-priority: 10 delivers at once, 5 when the device sees fit. */
  readonly priority: 10 | 5;
  readonly level: InterruptionLevel;
}

export function apnsMessage(content: PushContent, criticalAllowed: boolean): ApnsMessage {
  const level = interruptionLevel(content, criticalAllowed);
  const sound = level === 'critical' ? { critical: 1, name: 'default', volume: 1 } : 'default';
  const title = clip(content.alertTitle, ALERT_TITLE_MAX);
  const payload = fitted(content.alertBody, (body) => ({
    aps: {
      alert: { title, body },
      ...(content.actionToken === null ? {} : { category: PUSH_CATEGORY }),
      'interruption-level': level,
      sound,
      ...(content.incident === null ? {} : { 'thread-id': content.incident.id }),
    },
    ...(content.incident === null ? {} : { dozor: pushData(content.incident, content.actionToken, recipientOf(content)) }),
  }));
  return { payload, priority: level === 'active' && content.severity === 'warning' ? 5 : 10, level };
}

export interface FcmMessage {
  readonly data: Readonly<Record<string, string>>;
  readonly priority: 'HIGH' | 'NORMAL';
}

export function fcmMessage(content: PushContent): FcmMessage {
  const critical = isCriticalPage(content);
  const title = clip(content.alertTitle, ALERT_TITLE_MAX);
  const data = fitted(content.alertBody, (body) => ({
    ...(content.incident === null ? { severity: content.severity, ...recipientOf(content) } : pushData(content.incident, content.actionToken, recipientOf(content))),
    event: content.event,
    alert_title: title,
    alert_body: body,
    ...(critical ? { channel: ANDROID_CRITICAL_CHANNEL } : {}),
  }));
  return { data, priority: critical ? 'HIGH' : 'NORMAL' };
}
