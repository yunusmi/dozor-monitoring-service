// The handover of a schedule in the settings dialog of a layer (`PATCH /schedules/{id}`, T-429): the draft as typed, what is wrong with
// it, the input to send, and what a refusal of the server says. Pure: HandoffSection only draws it. Q-40 is not pre-checked here: the
// new rotation (the moved anchor, the turned member lists) is planned by the server, which refuses with 409 when it breaks Q-40.
import { isApiError } from '../../app/public';
import { ScheduleUpdateRequest } from './contract';
import type { MessageKey } from './messages';
import { scheduleHandoffBody, type HandoffInput } from './source';

export interface HandoffDraft {
  /** ISO weekday 1..7 (the select). */
  readonly dow: number;
  /** As typed in the time input. */
  readonly time: string;
}

/** A field of the section. */
export type HandoffField = 'dow' | 'time';

/** The draft of a stored handover: what the section shows when it opens (and again when the stored one changes under it). */
export const handoffDraftOf = (h: HandoffInput): HandoffDraft => ({ dow: h.handoffDow, time: h.handoffTime });

export const sameHandoff = (a: HandoffInput, b: HandoffInput): boolean => a.handoffDow === b.handoffDow && a.handoffTime === b.handoffTime;

const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;

export interface HandoffCheck {
  readonly fields: Partial<Record<HandoffField, MessageKey>>;
  /** What to send when nothing is wrong; null otherwise. */
  readonly input: HandoffInput | null;
  /** The input differs from the stored handover (`base`). */
  readonly changed: boolean;
}

/** Is the draft ready to send? A weekday 1..7 and a whole minute `HH:MM`; then the contract of the request as the last gate. */
export function checkHandoff(d: HandoffDraft, base: HandoffInput): HandoffCheck {
  const fields: Partial<Record<HandoffField, MessageKey>> = {};
  if (!Number.isInteger(d.dow) || d.dow < 1 || d.dow > 7) fields.dow = 'create_day';
  if (!CLOCK.test(d.time)) fields.time = 'create_time';
  if (fields.dow !== undefined || fields.time !== undefined) return { fields, input: null, changed: true };
  const input: HandoffInput = { handoffDow: d.dow, handoffTime: d.time };
  if (!ScheduleUpdateRequest.safeParse(scheduleHandoffBody(input, base)).success) return { fields: { time: 'create_time' }, input: null, changed: true };
  return { fields, input, changed: !sameHandoff(input, base) };
}

/** What the section says about a refused `PATCH /schedules/{id}`. */
export interface HandoffFailure {
  readonly key: MessageKey;
  /** The field the server named; null: the banner only. */
  readonly field: HandoffField | null;
  /** The data must be read again (it changed, or the change may be stored). */
  readonly refresh: boolean;
}

/** The field of a server path: `body.handoff_dow`, `body.handoff_time`; anything else (the version, the body) names none. */
export function handoffFieldOf(field: string | undefined): HandoffField | null {
  if (field === 'body.handoff_dow') return 'dow';
  if (field === 'body.handoff_time') return 'time';
  return null;
}

/** The refusals of `PATCH /schedules/{id}` (schedules.controller.ts `update`). */
export function handoffFailure(error: unknown, mayHaveBeenApplied: (e: unknown) => boolean): HandoffFailure {
  if (mayHaveBeenApplied(error)) return { key: 'failMaybe', field: null, refresh: true };
  if (isApiError(error)) {
    switch (error.code) {
      case 'forbidden':
      case 'insufficient_scope':
      case 'env_scope_denied':
        return { key: 'failForbidden', field: null, refresh: false };
      // somebody moved the handover since this section read it: the refresh brings theirs, the section shows it (and says so)
      case 'conflict':
        return { key: 'handoffConflict', field: null, refresh: true };
      // Q-40 with the turned lists and the overrides, too many overrides ahead, a schedule that cannot be computed: the data may have changed
      case 'invalid_state':
        return { key: 'handoffRefused', field: null, refresh: true };
      case 'validation_failed':
        return { key: 'handoffValidation', field: handoffFieldOf(error.field), refresh: false };
      case 'not_found':
        return { key: 'orderGone', field: null, refresh: true };
      default:
        break;
    }
  }
  return { key: 'failGeneric', field: null, refresh: false };
}
