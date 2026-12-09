// "Am I on call now" (GET /me/shift, T-311): pure rules over the schedules of the company as core reads them. Who is on call is always
// core (`effectiveTimeline`, overrides applied); this file only joins the stretches of one person over every schedule and layer.
import { effectiveTimeline, OnCallError, type Schedule as CoreSchedule } from '@dozor/core/oncall';

/** How far ahead the end of a shift is looked for. A stretch that reaches past it answers `until: null` (the client polls again). */
export const SHIFT_HORIZON_MS = 35 * 86_400_000;

export interface ShiftAnswer {
  readonly on_shift: boolean;
  readonly until: string | null;
}

const LAYERS = ['primary', 'secondary'] as const;

/**
 * Whether `userId` is on call at `now` in a layer of any of `schedules`, and until when without a break. A schedule core cannot read
 * adds nobody (as the notifier's onShiftNow); any other error is a defect and is thrown.
 */
export function shiftOf(schedules: readonly CoreSchedule[], userId: string, now: number, horizonMs: number = SHIFT_HORIZON_MS): ShiftAnswer {
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(horizonMs) || horizonMs <= 0) throw new RangeError('shiftOf: bad instant or horizon');
  const end = now + horizonMs;
  const mine: { start: number; end: number }[] = [];
  for (const schedule of schedules) {
    for (const kind of LAYERS) {
      if (!schedule.layers.some((l) => l.kind === kind)) continue;
      try {
        for (const seg of effectiveTimeline(schedule, kind, now, end)) if (seg.userId === userId && seg.end > seg.start) mine.push({ start: seg.start, end: seg.end });
      } catch (error) {
        if (!(error instanceof OnCallError)) throw error;
      }
    }
  }
  // The stretch that holds now: every interval that starts at or before the current end and lasts beyond it extends it.
  let reach = now;
  for (let grew = true; grew; ) {
    grew = false;
    for (const i of mine) {
      if (i.start <= reach && i.end > reach) {
        reach = i.end;
        grew = true;
      }
    }
  }
  if (reach === now) return { on_shift: false, until: null };
  return { on_shift: true, until: reach >= end ? null : new Date(reach).toISOString() };
}
