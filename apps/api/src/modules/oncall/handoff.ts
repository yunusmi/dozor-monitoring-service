// T-429: a new handover day and time of a schedule (owner answers Q-139 and Q-142). Pure: where the anchor moves and how far each
// layer's member list turns, so that the change takes effect from the next handover after now, the shift that holds now stretches or
// shrinks to it, the person on call now stays on, and the rotation goes on in the same order. Who is on call when is always core's
// (layerTimeline on probes of the schedule); this file only chooses among the schedules core can compute.
import { DAY, OnCallError, layerTimeline, scheduleConfigProblems, type LayerKind, type Schedule as CoreSchedule } from '@dozor/core/oncall';
import type { LayerRecord, ScheduleRecord } from './store.ts';

/** A new handover: ISO weekday 1..7 and `HH:MM` (the contract). */
export interface Handoff {
  readonly dow: number;
  readonly time: string;
}

export interface TurnedLayer {
  readonly id: string;
  readonly kind: LayerRecord['kind'];
  /** The members turned left by `turn` places: the same cyclic order, another first person. */
  readonly members: readonly string[];
  /** 0: the list is unchanged. */
  readonly turn: number;
}

export interface HandoffPlan {
  /** `YYYY-MM-DD`, on the new weekday (Q-32). */
  readonly anchorDate: string;
  /** In the record's order of layers. */
  readonly layers: readonly TurnedLayer[];
  /** The first handover of the reference layer after now under the new settings (epoch ms): the shift that holds now ends there. */
  readonly nextHandover: number;
}

const FIRST_DAY = 0;
const LAST_DAY = Date.UTC(9999, 11, 31) / DAY;
const mod = (a: number, n: number): number => ((a % n) + n) % n;
/** ISO weekday of a day number (1970-01-01 was a Thursday). */
const weekdayOf = (day: number): number => mod(day + 3, 7) + 1;
const dateOf = (day: number): string => new Date(day * DAY).toISOString().slice(0, 10);

/** The day number of a stored `YYYY-MM-DD`; null when it is not a calendar date from 1970 on. */
function dayOf(date: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const ms = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(ms) || ms < 0 || new Date(ms).toISOString().slice(0, 10) !== date) return null;
  return ms / DAY;
}

/**
 * The schedule as core computes its rotation, with `labels` instead of the members of each layer (by index of the layer): the layer's
 * rotation alone, no overrides, no vacations, no restrictions; Q-40 is not applied (`allow`), the probes only ask for positions.
 */
function probe(rec: ScheduleRecord, anchorDay: number, dow: number, time: string, labels: (l: LayerRecord) => readonly string[]): CoreSchedule {
  return {
    id: rec.id,
    timezone: rec.timezone,
    handoffDow: dow,
    handoffTime: time,
    anchorDate: dateOf(anchorDay),
    rules: { samePersonBothLayers: 'allow' },
    layers: rec.layers.map((l) => ({ kind: l.kind, rotationDays: l.rotationDays, offsetDays: l.offsetDays, members: [...labels(l)] })),
    overrides: [],
    vacations: [],
  };
}

/** Two alternating labels: consecutive shifts never merge, so the first segment after `now` ends at the next handover. */
const ALTERNATING = (): readonly string[] => ['a', 'b'];
/** The index of each member as its label: the position in the list that holds a moment. */
const POSITIONS = (l: LayerRecord): readonly string[] => l.members.map((_, i) => String(i));

/** The next handover of a layer after `now` (the end of the shift that holds `now`); null when core cannot tell within the horizon. */
function nextHandoverOf(s: CoreSchedule, kind: LayerKind, rotationDays: number, now: number): number | null {
  // a shift lasts `rotationDays` local days; two more cover a clock change and the instant of `now` inside its day
  const to = now + (rotationDays + 2) * DAY;
  const first = layerTimeline(s, kind, now, to)[0];
  if (first === undefined || first.userId === null || first.end >= to) return null;
  return first.end;
}

/** The position (index in the member list) the rotation of a layer gives at `now`; null when core gives nobody. */
function positionAt(s: CoreSchedule, kind: LayerKind, now: number): number | null {
  const label = layerTimeline(s, kind, now, now + 1)[0]?.userId;
  if (label === undefined || label === null || !/^\d{1,3}$/.test(label)) return null;
  return Number(label);
}

/**
 * The plan of a new handover, or null when the schedule (as stored, or with the new handover) cannot be computed.
 *
 * The reference is the primary layer (else the first one). Its shift that holds `now` ends at its first new handover after `now`; among
 * the anchors on the new weekday (they differ in the phase of the rotation when the shift length is not a whole number of weeks) the one
 * whose first new handover is nearest the handover that was due anyway is taken, the earlier of two equally near ones. For a weekly
 * rotation there is exactly one: the first new weekday and time after `now`. Of the equal anchors (a whole number of rotations of the
 * reference apart) the one nearest the stored anchor is taken. Every layer keeps its lag; each list is turned so that the position the
 * new rotation gives at `now` holds the person the stored rotation gives at `now`, and the next ones follow in the stored order.
 */
export function planHandoff(rec: ScheduleRecord, next: Handoff, now: number): HandoffPlan | null {
  try {
    return plan(rec, next, now);
  } catch (error) {
    // a range or an instant core does not compute (a clock at the end of 9999): the handover cannot be moved there
    if (error instanceof OnCallError) return null;
    throw error;
  }
}

function plan(rec: ScheduleRecord, next: Handoff, now: number): HandoffPlan | null {
  const anchor = dayOf(rec.anchorDate);
  const ref = rec.layers.find((l) => l.kind === 'primary') ?? rec.layers[0];
  if (anchor === null || ref === undefined || !Number.isSafeInteger(now)) return null;
  const stored = probe(rec, anchor, rec.handoffDow, rec.handoffTime, ALTERNATING);
  if (scheduleConfigProblems(stored).length > 0) return null;
  const due = nextHandoverOf(stored, ref.kind, ref.rotationDays, now);
  if (due === null) return null;

  // anchors on the new weekday with a distinct phase of the reference rotation: one per week of a rotation of whole weeks, else one
  // per day of the rotation (7 and a length that is no multiple of 7 have no common divisor)
  const phases = ref.rotationDays % 7 === 0 ? ref.rotationDays / 7 : ref.rotationDays;
  const base = anchor + (mod(next.dow - weekdayOf(anchor) + 3, 7) - 3);
  let best: { readonly day: number; readonly handover: number } | null = null;
  for (let m = 0; m < phases; m++) {
    const day = base + 7 * m;
    const candidate = probe(rec, day, next.dow, next.time, ALTERNATING);
    if (scheduleConfigProblems(candidate).length > 0) return null;
    const handover = nextHandoverOf(candidate, ref.kind, ref.rotationDays, now);
    if (handover === null) return null;
    const nearer = best === null || Math.abs(handover - due) < Math.abs(best.handover - due) || (Math.abs(handover - due) === Math.abs(best.handover - due) && handover < best.handover);
    if (nearer) best = { day, handover };
  }
  if (best === null) return null;

  // the same handovers of the reference repeat every `period` days: the anchor nearest the stored one, inside the dates of the contract
  const period = 7 * phases;
  let day = best.day + period * Math.round((anchor - best.day) / period);
  while (day < FIRST_DAY) day += period;
  while (day > LAST_DAY) day -= period;
  if (day < FIRST_DAY || weekdayOf(day) !== next.dow) return null;

  const before = probe(rec, anchor, rec.handoffDow, rec.handoffTime, POSITIONS);
  const after = probe(rec, day, next.dow, next.time, POSITIONS);
  const layers: TurnedLayer[] = [];
  for (const l of rec.layers) {
    const n = l.members.length;
    const was = positionAt(before, l.kind, now);
    const becomes = positionAt(after, l.kind, now);
    if (n === 0 || was === null || becomes === null || was >= n || becomes >= n) return null;
    const turn = mod(was - becomes, n);
    layers.push({ id: l.id, kind: l.kind, turn, members: l.members.map((_, j) => l.members[(j + turn) % n] ?? '') });
  }
  return { anchorDate: dateOf(day), layers, nextHandover: best.handover };
}
