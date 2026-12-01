import { MAX_MEMBERS, MAX_RANGE_MS, MAX_ROTATION_DAYS, scheduleConfigProblems } from './config.ts';
import { DAY, HOUR, floorDiv, localDayNumber, localToUtc, mod, parseClock, parseDate } from './time.ts';
import type { Interval, Layer, LayerKind, NobodyReason, Override, Schedule, ScheduleRules, Segment, Severity } from './types.ts';

export const REMINDER_LEAD_MS = 24 * HOUR;

function layerOf(s: Schedule, kind: LayerKind): Layer | undefined {
  return s.layers.find((l) => l.kind === kind);
}

function usable(l: Layer): boolean {
  return (
    l.members.length > 0 &&
    l.members.length <= MAX_MEMBERS &&
    Number.isInteger(l.rotationDays) &&
    l.rotationDays >= 1 &&
    l.rotationDays <= MAX_ROTATION_DAYS &&
    Number.isInteger(l.offsetDays)
  );
}

/** Ranges are bounded so that no call can be asked to produce an unbounded list. A longer range is a caller bug. */
function assertRange(from: number, to: number): void {
  if (!Number.isFinite(from) || !Number.isFinite(to)) throw new RangeError('range bounds must be finite');
  if (to - from > MAX_RANGE_MS) throw new RangeError('range is longer than MAX_RANGE_MS');
}

interface Rotation {
  readonly tz: string;
  readonly anchor: number;
  readonly handoffMs: number;
}

/** Null when the schedule-level fields are malformed: the answer is then "nobody (invalid_schedule)", never a guess. */
function rotationOf(s: Schedule): Rotation | null {
  if (scheduleConfigProblems(s).length > 0) return null;
  const anchor = parseDate(s.anchorDate);
  const handoffMs = parseClock(s.handoffTime);
  return anchor === null || handoffMs === null ? null : { tz: s.timezone, anchor, handoffMs };
}

function shiftStart(r: Rotation, l: Layer, k: number): number {
  return localToUtc(r.anchor + l.offsetDays + k * l.rotationDays, r.handoffMs, r.tz);
}

function shiftIndexAt(r: Rotation, l: Layer, t: number): number {
  let k = floorDiv(localDayNumber(t, r.tz) - r.anchor - l.offsetDays, l.rotationDays);
  while (shiftStart(r, l, k + 1) <= t) k++;
  while (shiftStart(r, l, k) > t) k--;
  return k;
}

function mergeBy(segs: readonly Segment[], key: (g: Segment) => string): Segment[] {
  const out: Segment[] = [];
  for (const g of segs) {
    if (g.end <= g.start) continue;
    const last = out[out.length - 1];
    if (last && last.end === g.start && key(last) === key(g)) out[out.length - 1] = { ...last, end: g.end };
    else out.push(g);
  }
  return out;
}

const fullKey = (g: Segment): string => `${g.userId ?? ''}|${g.source}|${g.nobody ?? ''}`;
const userKey = (g: Segment): string => `${g.userId ?? ''}|${g.nobody ?? ''}`;

function nobodySegment(from: number, to: number, nobody: NobodyReason): Segment[] {
  return [{ start: from, end: to, userId: null, source: 'layer', nobody }];
}

/** Who a layer puts on call over [from, to), vacations applied, overrides ignored. Gapless, merged. */
export function layerTimeline(s: Schedule, kind: LayerKind, from: number, to: number): Segment[] {
  assertRange(from, to);
  if (to <= from) return [];
  const l = layerOf(s, kind);
  if (!l) return nobodySegment(from, to, 'no_layer');
  const rot = rotationOf(s);
  if (!rot) return nobodySegment(from, to, 'invalid_schedule');
  if (!usable(l)) return nobodySegment(from, to, 'invalid_layer');

  const members = l.members;
  const n = members.length;
  const vac = s.vacations.filter((v) => v.endsAt > from && v.startsAt < to && v.endsAt > v.startsAt && members.includes(v.userId));
  const onVacation = (u: string, t: number): boolean => vac.some((v) => v.userId === u && v.startsAt <= t && t < v.endsAt);

  const out: Segment[] = [];
  let k = shiftIndexAt(rot, l, from);
  let st = shiftStart(rot, l, k);
  while (st < to) {
    const following = shiftStart(rot, l, k + 1);
    const a = Math.max(st, from);
    const b = Math.min(following, to);
    const first = mod(k, n);
    const cuts = new Set<number>([a, b]);
    for (const v of vac) {
      if (v.startsAt > a && v.startsAt < b) cuts.add(v.startsAt);
      if (v.endsAt > a && v.endsAt < b) cuts.add(v.endsAt);
    }
    const points = [...cuts].sort((x, y) => x - y);
    for (let i = 0; i + 1 < points.length; i++) {
      const p = points[i] ?? a;
      const q = points[i + 1] ?? b;
      let who: string | null = null;
      // A member on vacation is skipped: the next one in rotation order who is free covers the piece.
      // The rotation itself is not shifted by a cover (Q-40 "does a cover shift the rotation" stays open).
      for (let j = 0; j < n && who === null; j++) {
        const m = members[(first + j) % n];
        if (m !== undefined && !onVacation(m, p)) who = m;
      }
      out.push(who === null ? { start: p, end: q, userId: null, source: 'layer', nobody: 'all_on_vacation' } : { start: p, end: q, userId: who, source: 'layer' });
    }
    k++;
    st = following;
  }
  return mergeBy(out, fullKey);
}

/**
 * Order of overlapping overrides, a strict total order (so the result never depends on input order):
 *  1. a swap override beats every manual one; among swaps the newer (createdAt) wins, then the greater id;
 *  2. among manual overrides `rules.overlapWinner` decides (Q-40): 'newer' = later createdAt;
 *     'narrower' = shorter span, then later createdAt; the greater id is the last tie-break.
 * Swaps are on top because an accepted swap must give the whole interval to the recipient.
 */
function beats(x: Override, y: Override, rule: ScheduleRules['overlapWinner']): boolean {
  if (x.kind !== y.kind) return x.kind === 'swap';
  if (x.kind === 'manual' && rule === 'narrower') {
    const wx = x.endsAt - x.startsAt;
    const wy = y.endsAt - y.startsAt;
    if (wx !== wy) return wx < wy;
  }
  if (x.createdAt !== y.createdAt) return x.createdAt > y.createdAt;
  return x.id > y.id;
}

interface Clipped {
  readonly o: Override;
  readonly a: number;
  readonly b: number;
}

/** Overrides flattened to non-overlapping merged segments; only covered time is present. */
export function overrideTimeline(s: Schedule, from: number, to: number): Segment[] {
  assertRange(from, to);
  const items: Clipped[] = s.overrides
    .filter((o) => o.endsAt > o.startsAt && o.endsAt > from && o.startsAt < to)
    .map((o) => ({ o, a: Math.max(o.startsAt, from), b: Math.min(o.endsAt, to) }))
    .sort((x, y) => x.a - y.a);
  const points = [...new Set(items.flatMap((i) => [i.a, i.b]))].sort((x, y) => x - y);
  const out: Segment[] = [];
  let active: Clipped[] = [];
  let next = 0;
  for (let i = 0; i + 1 < points.length; i++) {
    const p = points[i] ?? from;
    const q = points[i + 1] ?? to;
    for (let it = items[next]; it !== undefined && it.a <= p; it = items[next]) {
      active.push(it);
      next++;
    }
    active = active.filter((x) => x.b > p);
    let best: Clipped | undefined;
    for (const x of active) if (!best || beats(x.o, best.o, s.rules.overlapWinner)) best = x;
    if (best) out.push({ start: p, end: q, userId: best.o.userId, source: 'override' });
  }
  return mergeBy(out, fullKey);
}

function overlay(base: readonly Segment[], top: readonly Segment[]): Segment[] {
  const out: Segment[] = [];
  let j = 0;
  for (const seg of base) {
    let cur = seg.start;
    while (j < top.length && (top[j]?.end ?? Infinity) <= cur) j++;
    for (let i = j; i < top.length; i++) {
      const o = top[i];
      if (!o || o.start >= seg.end) break;
      if (o.start > cur) out.push({ ...seg, start: cur, end: o.start });
      out.push({ ...o, start: Math.max(o.start, cur), end: Math.min(o.end, seg.end) });
      cur = Math.min(o.end, seg.end);
    }
    if (cur < seg.end) out.push({ ...seg, start: cur });
  }
  return mergeBy(out, fullKey);
}

/**
 * Who is on call in a layer once overrides are applied. The primary layer is always overridden;
 * the reserve layer only when `rules.overridesApplyTo` is 'all_layers' (Q-32).
 */
export function effectiveTimeline(s: Schedule, kind: LayerKind, from: number, to: number): Segment[] {
  const base = layerTimeline(s, kind, from, to);
  return kind === 'primary' || s.rules.overridesApplyTo === 'all_layers' ? overlay(base, overrideTimeline(s, from, to)) : base;
}

/** The final answer of R1: overrides over the primary layer. Gapless over [from, to). */
export function finalTimeline(s: Schedule, from: number, to: number): Segment[] {
  return effectiveTimeline(s, 'primary', from, to);
}

export interface ScheduleTimeline {
  readonly layers: readonly { readonly kind: LayerKind; readonly segments: readonly Segment[] }[];
  readonly overrides: readonly Segment[];
  readonly final: readonly Segment[];
}

/** Everything R1 draws for [from, to): one row per layer present, the overrides row and the final row. */
export function timeline(s: Schedule, from: number, to: number): ScheduleTimeline {
  const kinds: LayerKind[] = (['primary', 'secondary'] as const).filter((k) => k === 'primary' || layerOf(s, k) !== undefined);
  return {
    layers: kinds.map((kind) => ({ kind, segments: layerTimeline(s, kind, from, to) })),
    overrides: overrideTimeline(s, from, to),
    final: finalTimeline(s, from, to),
  };
}

/**
 * Intervals of the layer in which only critical pages are allowed, merged, clipped to [from, to).
 * Window edges are wall-clock times resolved like handoffs: a time that happens twice means its first occurrence,
 * a time that does not exist means the instant after the gap. `onCallAt` is defined through this function,
 * so the two can never disagree.
 */
export function criticalOnlyIntervals(s: Schedule, kind: LayerKind, from: number, to: number): Interval[] {
  assertRange(from, to);
  const l = layerOf(s, kind);
  if (!l || scheduleConfigProblems(s).length > 0) return [];
  const raw: Interval[] = [];
  const firstDay = localDayNumber(from, s.timezone) - 1;
  const lastDay = localDayNumber(to, s.timezone);
  for (const r of l.restrictions ?? []) {
    const f = parseClock(r.from);
    const e = parseClock(r.to, true);
    if (f === null || e === null || f === e) continue;
    for (let d = firstDay; d <= lastDay; d++) {
      const start = localToUtc(d, f, s.timezone);
      const end = f < e ? localToUtc(d, e, s.timezone) : localToUtc(d + 1, e, s.timezone);
      const a = Math.max(start, from);
      const b = Math.min(end, to);
      if (b > a) raw.push({ start: a, end: b });
    }
  }
  raw.sort((x, y) => x.start - y.start);
  const out: Interval[] = [];
  for (const i of raw) {
    const last = out[out.length - 1];
    if (last && i.start <= last.end) out[out.length - 1] = { start: last.start, end: Math.max(last.end, i.end) };
    else out.push(i);
  }
  return out;
}

export interface OnCall {
  readonly userId: string | null;
  readonly source: 'override' | 'layer';
  readonly nobody?: NobodyReason;
  /** Only critical pages go to this person right now (a layer restriction; overrides are never restricted). */
  readonly criticalOnly: boolean;
}

/** Who is on call at t in the given layer, overrides applied as `effectiveTimeline` does. */
export function onCallAt(s: Schedule, t: number, kind: LayerKind = 'primary'): OnCall {
  const seg = effectiveTimeline(s, kind, t, t + 1)[0];
  if (!seg) throw new RangeError('t must be finite');
  const criticalOnly = seg.source === 'layer' && seg.userId !== null && criticalOnlyIntervals(s, kind, t, t + 1).length > 0;
  return seg.nobody === undefined
    ? { userId: seg.userId, source: seg.source, criticalOnly }
    : { userId: seg.userId, source: seg.source, nobody: seg.nobody, criticalOnly };
}

export function pagesAllowed(who: OnCall, severity: Severity): boolean {
  return who.userId !== null && (!who.criticalOnly || severity === 'critical');
}

export interface Run {
  readonly userId: string;
  readonly start: number;
  readonly end: number;
}

const CHUNK_MS = 60 * DAY;

/** Continuous runs of one person (a layer shift followed by an override of the same person is one run). */
function shiftRuns(s: Schedule, kind: LayerKind, from: number, to: number): Run[] {
  return mergeBy(effectiveTimeline(s, kind, from, to), userKey).flatMap((g) => (g.userId === null ? [] : [{ userId: g.userId, start: g.start, end: g.end }]));
}

/** Extends a run clipped by a query window to its real start and end (searching at most MAX_RANGE_MS each way). */
function expandRun(s: Schedule, kind: LayerKind, r: Run): Run {
  let { start, end } = r;
  for (let spent = 0; spent < MAX_RANGE_MS; spent += CHUNK_MS) {
    const next = shiftRuns(s, kind, end, end + CHUNK_MS)[0];
    if (!next || next.userId !== r.userId || next.start !== end) break;
    const before = end;
    end = next.end;
    if (end < before + CHUNK_MS) break;
  }
  for (let spent = 0; spent < MAX_RANGE_MS; spent += CHUNK_MS) {
    const runs = shiftRuns(s, kind, start - CHUNK_MS, start);
    const prev = runs[runs.length - 1];
    if (!prev || prev.userId !== r.userId || prev.end !== start) break;
    const before = start;
    start = prev.start;
    if (start > before - CHUNK_MS) break;
  }
  return { userId: r.userId, start, end };
}

/**
 * First shift of the user that starts strictly after `after` and before `after + horizonMs`, with its real end
 * (also when the end lies beyond the horizon), else null.
 */
export function nextShift(s: Schedule, userId: string, after: number, horizonMs: number, kind: LayerKind = 'primary'): Run | null {
  const found = shiftRuns(s, kind, after, after + horizonMs).find((g) => g.userId === userId && g.start > after);
  return found ? expandRun(s, kind, found) : null;
}

export interface Reminder {
  readonly userId: string;
  readonly shiftStart: number;
  readonly remindAt: number;
}

/**
 * Reminders whose time falls in (since, until]; a shift is announced `leadMs` (default 24 h) before it starts.
 * A shift created less than `leadMs` before its start has no moment in the past windows: use `reminderForNewShift`.
 */
export function remindersDue(s: Schedule, since: number, until: number, leadMs: number = REMINDER_LEAD_MS, kind: LayerKind = 'primary'): Reminder[] {
  if (until <= since) return [];
  const from = since + leadMs;
  return shiftRuns(s, kind, from, until + leadMs + 1)
    .filter((g) => g.start > from && g.start <= until + leadMs)
    .map((g) => ({ userId: g.userId, shiftStart: g.start, remindAt: g.start - leadMs }));
}

/** For an override or swap created at `now`: the reminder to send, immediately when 24 h before the start has passed. Null for a shift that already began. */
export function reminderForNewShift(userId: string, shiftStart: number, now: number, leadMs: number = REMINDER_LEAD_MS): Reminder | null {
  return shiftStart <= now ? null : { userId, shiftStart, remindAt: Math.max(shiftStart - leadMs, now) };
}

export interface CalendarEvent {
  /** Stable: built from the real start of the run, so clipping the export window never changes it. */
  readonly uid: string;
  readonly scheduleId: string;
  readonly userId: string;
  /** Real bounds of the run, not clipped to the export window. */
  readonly start: number;
  readonly end: number;
}

/** Data for an .ics/Google export: one event per continuous run of the person that touches [from, to). */
export function calendarEvents(s: Schedule, from: number, to: number, userId?: string, kind: LayerKind = 'primary'): CalendarEvent[] {
  const seen = new Set<string>();
  const out: CalendarEvent[] = [];
  for (const g of shiftRuns(s, kind, from, to)) {
    if (userId !== undefined && g.userId !== userId) continue;
    const real = expandRun(s, kind, g);
    const uid = `${s.id}:${kind}:${real.userId}:${real.start}`;
    if (seen.has(uid)) continue;
    seen.add(uid);
    out.push({ uid, scheduleId: s.id, userId: real.userId, start: real.start, end: real.end });
  }
  return out;
}
