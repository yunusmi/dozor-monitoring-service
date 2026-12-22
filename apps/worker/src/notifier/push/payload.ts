// The bodies of one push, built from facts only (pure, no I/O). Shapes follow @dozor/contracts/push (ApnsPayload, FcmDataMessage):
//
//   APNs  aps.alert {title, body}; aps.category INCIDENT (the actions ACK, ESCALATE, SNOOZE) when the push carries an action token;
//         critical incident on a device that allows critical alerts -> interruption-level critical, sound {critical: 1, volume 1};
//         critical without that permission -> time-sensitive (it still breaks through a Focus that allows time-sensitive ones);
//         warning, recovery and notices -> active, sound "default" (a normal alert).
//         `dozor` carries the incident fields, the one-time action token and the recipient (contracts PushData). A page without an
//         incident has no `dozor`, so no recipient either: it carries no token, nothing to act on (iOS shows its alert as it is).
//         With the action token `dozor` (and the FCM data) also carries escalation_level, the level of the page (T-312, pageLevel), as a
//         string; the app sends it as expect_level of the escalate action. No token, or a level not known exactly: no escalation_level.
//         `org_id` (T-415) is the id of the company of the page, beside the recipient: the app sends it as X-Dozor-Org when it acts
//         with its session (a page of another company than the one chosen in the app). The id only, never the company name.
//   FCM   a DATA message (the app draws it, so it can use the channel `critical` with bypass DND and a full-screen intent):
//         priority HIGH for a critical incident, NORMAL otherwise; every data value is a string; the recipient and org_id in every
//         message.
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
  /**
   * T-312: the escalation_level of the incident as of this page (pageLevel), never a later one. It travels as `escalation_level` only with
   * an action token, and the app sends it as `expect_level` when the person escalates. null (or absent) when the level of the page is
   * not known exactly: the push carries none and the app reads the incident first, as before T-312.
   */
  readonly escalationLevel?: number | null;
}

/** Where a page came from: the fan-out message (the parent outbox row of the delivery) and what was written after it. */
export interface PageOrigin {
  /** The audience of the fan-out message (core/payload.ts AUDIENCES). */
  readonly audience: string;
  /** The step index of an escalation message: the level that escalation set. null when the message has none. */
  readonly index: number | null;
  /** Whether an escalation message of the same incident was written after the fan-out message (a later step in the outbox order). */
  readonly steppedSince: boolean;
}

const isLevel = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/**
 * The escalation level of the incident as of the page (T-312), or null when it is not known exactly; `current` is the stored
 * incidents.escalation_level read with the page.
 *
 * An escalation message carries the index its step set, which is the level of its page whatever happened later. Any other page (opening,
 * repeat, severity raise, the admins page) was decided at the level the incident had then: the level only moves with an escalation step
 * (core escalate), every step writes an escalation message of its incident in the transaction that moves it, and decisions on one
 * incident are serialised by its row lock, so a level move after the page is an escalation message later in the outbox order. With none,
 * the stored level is still the page's; with one, the page's level is unknown here and none is sent. Nothing malformed is guessed at.
 */
export function pageLevel(origin: PageOrigin | null, current: unknown): number | null {
  if (origin === null || !isLevel(current)) return null;
  if (origin.audience === 'escalation' && origin.index !== null) {
    // The step of this page set the level to its index; the level never goes down, so a lower stored one is a row nobody wrote.
    return isLevel(origin.index) && origin.index <= current ? origin.index : null;
  }
  return origin.steppedSince ? null : current;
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
  /**
   * T-415: the id of the company the page belongs to (the tenant of the delivery). The app sends it as `X-Dozor-Org` when it acts on
   * the page with its session, so an action on a page of another company than the chosen one does not go to the chosen one (404).
   * The id only, never the company name. PushSender.handle stamps it on every page it sends. Absent, null or anything but an id:
   * left out, and the app uses the company chosen in it, as before T-415.
   */
  readonly orgId?: string | null;
}

interface Routing {
  readonly recipient?: string;
  readonly org_id?: string;
}

/** The recipient and the company of the page, each only when it is an id (see PushContent.recipient and orgId). */
function routingOf(content: PushContent): Routing {
  const { recipient, orgId } = content;
  return {
    ...(recipient !== null && PushData.shape.recipient.safeParse(recipient).success ? { recipient } : {}),
    ...(typeof orgId === 'string' && PushData.shape.incident_id.safeParse(orgId).success ? { org_id: orgId } : {}),
  };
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

/** The level of the page as contracts PushData.escalation_level, only beside an action token (nothing to escalate without one). */
function levelOf(incident: PushIncident, token: string | null): { escalation_level: string } | Record<string, never> {
  const level = incident.escalationLevel;
  if (token === null || !isLevel(level)) return {};
  const value = String(level);
  return PushData.shape.escalation_level.safeParse(value).success ? { escalation_level: value } : {};
}

function pushData(incident: PushIncident, token: string | null, routing: Routing): Record<string, string> {
  return {
    ...routing,
    incident_id: incident.id,
    number: String(incident.number),
    severity: incident.severity,
    title: clip(incident.title, INCIDENT_TITLE_MAX),
    env_id: incident.envId,
    ...(incident.escalateAtMs === null || !Number.isFinite(incident.escalateAtMs) ? {} : { escalate_at: new Date(incident.escalateAtMs).toISOString() }),
    ...(token === null ? {} : { action_token: token }),
    ...levelOf(incident, token),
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
    ...(content.incident === null ? {} : { dozor: pushData(content.incident, content.actionToken, routingOf(content)) }),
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
    ...(content.incident === null ? { severity: content.severity, ...routingOf(content) } : pushData(content.incident, content.actionToken, routingOf(content))),
    event: content.event,
    alert_title: title,
    alert_body: body,
    ...(critical ? { channel: ANDROID_CRITICAL_CHANNEL } : {}),
  }));
  return { data, priority: critical ? 'HIGH' : 'NORMAL' };
}
