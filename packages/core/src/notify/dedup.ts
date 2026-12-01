// Deduplication key of a notification: the same key means the same message to the same recipient.
import type { NotifyEvent } from './routing.ts';

export interface DedupInput {
  readonly orgId: string;
  /** The incident (or other subject, for example the digest day) the message is about. */
  readonly subjectId: string;
  readonly event: NotifyEvent;
  /** Recipient: an org channel id or a user id with the channel type. */
  readonly recipient: string;
  /** Escalation level index, 0 for the first. */
  readonly step: number;
  /** Repeat counter of reminders on an open incident, 0 for the first message. */
  readonly repeat: number;
}

/** Length-prefixed parts: no value can imitate a separator, so different inputs never collide. */
export function notificationDedupKey(input: DedupInput): string {
  if (!Number.isInteger(input.step) || input.step < 0 || !Number.isInteger(input.repeat) || input.repeat < 0) {
    throw new RangeError('step and repeat must be non-negative integers');
  }
  const parts = [input.orgId, input.subjectId, input.event, input.recipient, String(input.step), String(input.repeat)];
  return `notify:v1:${parts.map((p) => `${p.length}:${p}`).join('|')}`;
}
