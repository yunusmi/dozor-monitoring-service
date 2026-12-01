// Deduplication key of a notification: the same key means the same message to the same recipient.
import type { NotifyEvent } from './routing.ts';

export interface DedupInput {
  readonly orgId: string;
  /** The incident (or other subject, for example the digest day) the message is about. */
  readonly subjectId: string;
  readonly event: NotifyEvent;
  /** Recipient: an org channel id or a user id with the channel type. */
  readonly recipient: string;
  /** Device the message goes to (push), null for other channels. */
  readonly deviceId: string | null;
  /** Escalation level index, 0 for the first. */
  readonly step: number;
  /** Index of the step of the personal rule, 0 when there is no personal sequence. */
  readonly ruleStep: number;
  /** Repeat counter of reminders on an open incident, 0 for the first message. */
  readonly repeat: number;
}

/** Length-prefixed parts: no value can imitate a separator, so different inputs never collide. */
export function notificationDedupKey(input: DedupInput): string {
  for (const n of [input.step, input.ruleStep, input.repeat]) {
    if (!Number.isInteger(n) || n < 0) throw new RangeError('step, ruleStep and repeat must be non-negative integers');
  }
  const parts = [
    input.orgId, input.subjectId, input.event, input.recipient,
    input.deviceId === null ? '-' : `d:${input.deviceId}`,
    String(input.step), String(input.ruleStep), String(input.repeat),
  ];
  return `notify:v2:${parts.map((p) => `${p.length}:${p}`).join('|')}`;
}
