import { HOUR, floorDiv, localDayNumber, localMinuteOfDay, localToUtc, mod, parseClock, parseDate } from './time.ts';
import type { Interval, Layer, LayerKind, NobodyReason, Override, Schedule, Segment, Severity } from './types.ts';

export const REMINDER_LEAD_MS = 24 * HOUR;

function layerOf(s: Schedule, kind: LayerKind): Layer | undefined {
  return s.layers.find((l) => l.kind === kind);
}

function usable(l: Layer): boolean {
  return l.members.length > 0 && Number.isInteger(l.rotationDays) && l.rotationDays >= 1 && Number.isInteger(l.offsetDays);
}

function anchorDay(s: Schedule): number {
  const given = s.anchorDate === undefined ? null : parseDate(s.anchorDate);
  return given ?? mod(s.handoffDow - 4, 7); // 1970-01-01 was a Thursday
}

function shiftStart(s: Schedule, l: Layer, k: number): number {
  const day = anchorDay(s) + l.offsetDays + k * l.rotationDays;
  return localToUtc(day, parseClock(s.handoffTime) ?? 0, s.timezone);
}

function shiftIndexAt(s: Schedule, l: Layer, t: number): number {
  const day = localDayNumber(t, s.timezone);
  let k = floorDiv(day - anchorDay(s) - l.offsetDays, l.rotationDays);
  while (shiftStart(s, l, k + 1) <= t) k++;
  while (shiftStart(s, l, k) > t) k--;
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
  if (to <= from) return [];
  const l = layerOf(s, kind);
  if (!l) return nobodySegment(from, to, 'no_layer');
  if (!usable(l)) return nobodySegment(from, to, 'invalid_layer');

  const members = l.members;
  const n = members.length;
  const vac = s.vacations.filter((v) => v.endsAt > from && v.startsAt < to && v.endsAt > v.startsAt && members.includes(v.userId));
  const onVacation = (u: string, t: number): boolean => vac.some((v) => v.userId === u && v.startsAt <= t && t < v.endsAt);

  const out: Segment[] = [];
  for (let k = shiftIndexAt(s, l, from); ; k++) {
    const st = shiftStart(s, l, k);
    if (st >= to) break;
    const a = Math.max(st, from);
    const b = Math.min(shiftStart(s, l, k + 1), to);
    const first = mod(k, n);
    const cuts = new Set<number>([a, b]);
    for (const v of vac) {
      if (v.startsAt > a && v.startsAt < b) cuts.add(v.startsAt);
      if (v.endsAt > a && v.endsAt < b) cuts.add(v.endsAt);
    }
    const points = [...cuts].sort((x, y) => x - y);
    for (let i = 0; i + 1 < points.length; i++) {
      const p = points[i] as number;
      const q = points[i + 1] as number;
      let who: string | null = null;
      // A member on vacation is skipped: the next one in rotation order who is free covers the piece.
      for (let j = 0; j < n && who === null; j++) {
        const m = members[(first + j) % n] as string;
        if (!onVacation(m, p)) who = m;
      }
      out.push(who === null ? { start: p, end: q, userId: null, source: 'layer', nobody: 'all_on_vacation' } : { start: p, end: q, userId: who, source: 'layer' });
    }
  }
  return mergeBy(out, fullKey);
}

/**
 * Overlap order of overrides (documented rule): the override that starts later wins (the most recent decision);
 * on equal starts the shorter one wins; on equal length the greater id wins. Deterministic for any input.
 */
function beats(x: Override, y: Override): boolean {
  if (x.startsAt !== y.startsAt) return x.startsAt > y.startsAt;
  if (x.endsAt !== y.endsAt) return x.endsAt < y.endsAt;
  return x.id > y.id;
}

interface Clipped {
  readonly o: Override;
  readonly a: number;
  readonly b: number;
}

/** Overrides flattened to non-overlapping merged segments; only covered time is present. */
export function overrideTimeline(s: Schedule, from: number, to: number): Segment[] {
  const items: Clipped[] = s.overrides
    .filter((o) => o.endsAt > o.startsAt && o.endsAt > from && o.startsAt < to)
    .map((o) => ({ o, a: Math.max(o.startsAt, from), b: Math.min(o.endsAt, to) }))
    .sort((x, y) => x.a - y.a);
  const points = [...new Set(items.flatMap((i) => [i.a, i.b]))].sort((x, y) => x - y);
  const out: Segment[] = [];
  let active: Clipped[] = [];
  let next = 0;
  for (let i = 0; i + 1 < points.length; i++) {
    const p = points[i] as number;
    const q = points[i + 1] as number;
    for (let it = items[next]; it !== undefined && it.a <= p; it = items[next]) {
      active.push(it);
      next++;
    }
    active = active.filter((x) => x.b > p);
    let best: Clipped | undefined;
    for (const x of active) if (!best || beats(x.o, best.o)) best = x;
    if (best) out.push({ start: p, end: q, userId: best.o.userId, source: 'override' });
  }
  return mergeBy(out, fullKey);
}

function overlay(base: readonly Segment[], top: readonly Segment[]): Segment[] {
  const out: Segment[] = [];
  let j = 0;
  for (const seg of base) {
    let cur = seg.start;
    while (j < top.length && (top[j] as Segment).end <= cur) j++;
    for (let i = j; i < top.length && (top[i] as Segment).start < seg.end; i++) {
      const o = top[i] as Segment;
      if (o.start > cur) out.push({ ...seg, start: cur, end: o.start });
      out.push({ ...o, start: Math.max(o.start, cur), end: Math.min(o.end, seg.end) });
      cur = Math.min(o.end, seg.end);
    }
    if (cur < seg.end) out.push({ ...seg, start: cur });
  }
  return mergeBy(out, fullKey);
}

/** The final answer of R1: overrides over the primary layer. Gapless over [from, to). */
export function finalTimeline(s: Schedule, from: number, to: number): Segment[] {
  if (to <= from) return [];
  return overlay(layerTimeline(s, 'primary', from, to), overrideTimeline(s, from, to));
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

function inWindow(minute: number, fromMin: number, toMin: number): boolean {
  return fromMin < toMin ? minute >= fromMin && minute < toMin : minute >= fromMin || minute < toMin;
}

/** Intervals of the layer in which only critical pages are allowed (local wall-clock windows), merged, clipped to [from, to). */
export function criticalOnlyIntervals(s: Schedule, kind: LayerKind, from: number, to: number): Interval[] {
  const l = layerOf(s, kind);
  const raw: Interval[] = [];
  const firstDay = localDayNumber(from, s.timezone) - 1;
  const lastDay = localDayNumber(to, s.timezone);
  for (const r of l?.restrictions ?? []) {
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

/** Who is on call at t. `primary` includes overrides; `secondary` is the bare layer. */
export function onCallAt(s: Schedule, t: number, kind: LayerKind = 'primary'): OnCall {
  const seg = (kind === 'primary' ? finalTimeline(s, t, t + 1) : layerTimeline(s, kind, t, t + 1))[0] as Segment;
  let criticalOnly = false;
  if (seg.source === 'layer' && seg.userId !== null) {
    const minute = localMinuteOfDay(t, s.timezone);
    criticalOnly = (layerOf(s, kind)?.restrictions ?? []).some((r) => {
      const f = parseClock(r.from);
      const e = parseClock(r.to, true);
      return f !== null && e !== null && f !== e && inWindow(minute, f, e);
    });
  }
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

/** Continuous runs of one person (a layer shift followed by an override of the same person is one run). */
function shiftRuns(s: Schedule, from: number, to: number): Run[] {
  return mergeBy(finalTimeline(s, from, to), userKey).flatMap((g) => (g.userId === null ? [] : [{ userId: g.userId, start: g.start, end: g.end }]));
}

/** First shift of the user that starts strictly after `after` and before `after + horizonMs`, else null. */
export function nextShift(s: Schedule, userId: string, after: number, horizonMs: number): Run | null {
  return shiftRuns(s, after, after + horizonMs).find((g) => g.userId === userId && g.start > after) ?? null;
}

export interface Reminder {
  readonly userId: string;
  readonly shiftStart: number;
  readonly remindAt: number;
}

/** Reminders whose time falls in (since, until]; a shift is announced `leadMs` (default 24 h) before it starts. */
export function remindersDue(s: Schedule, since: number, until: number, leadMs: number = REMINDER_LEAD_MS): Reminder[] {
  if (until <= since) return [];
  const from = since + leadMs;
  return shiftRuns(s, from, until + leadMs + 1)
    .filter((g) => g.start > from && g.start <= until + leadMs)
    .map((g) => ({ userId: g.userId, shiftStart: g.start, remindAt: g.start - leadMs }));
}

export interface CalendarEvent {
  readonly uid: string;
  readonly scheduleId: string;
  readonly userId: string;
  readonly start: number;
  readonly end: number;
}

/** Data for an .ics/Google export: one event per continuous run of the person, clipped to [from, to). */
export function calendarEvents(s: Schedule, from: number, to: number, userId?: string): CalendarEvent[] {
  return shiftRuns(s, from, to)
    .filter((g) => userId === undefined || g.userId === userId)
    .map((g) => ({ uid: `${s.id}:${g.userId}:${g.start}`, scheduleId: s.id, userId: g.userId, start: g.start, end: g.end }));
}
