import {
  MAX_INSTANT,
  MAX_RANGE_MS,
  MAX_REMINDER_LEAD_MS,
  MAX_RESTRICTIONS,
  MIN_REMINDER_LEAD_MS,
  assertInstant,
  assertRange,
  isLayerKind,
  isSeverity,
  list,
  scheduleConfigProblems,
  usableLayer,
  usableOverride,
  usableRestriction,
  usableVacation,
} from './config.ts';
import { OnCallError } from './errors.ts';
import { HOUR, floorDiv, isIntIn, localDayNumber, localToUtcIn, mod, parseClock, parseDate, zoneOf } from './time.ts';
import type { Zone, ZoneCache } from './time.ts';
import type { Interval, Layer, LayerKind, NobodyReason, Override, Schedule, Segment, Severity } from './types.ts';

export const REMINDER_LEAD_MS = 24 * HOUR;

function assertKind(kind: LayerKind): void {
  if (!isLayerKind(kind)) throw new OnCallError('bad_option', 'kind');
}

function layerOf(s: Schedule, kind: LayerKind): Layer | undefined {
  return list(s.layers).find((l) => l.kind === kind);
}

/** First index of a sorted array whose value is greater than x. */
function upperBound(sorted: readonly number[], x: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((sorted[mid] ?? Infinity) <= x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** A segment that remembers which rotation shift it belongs to (layer pieces only). */
interface Piece extends Segment {
  readonly shift?: number;
}

function mergePieces(pieces: readonly Piece[]): Segment[] {
  const out: Segment[] = [];
  for (const { start, end, userId, source, nobody } of pieces) {
    const last = out[out.length - 1];
    if (last && last.end === start && last.userId === userId && last.source === source && last.nobody === nobody) out[out.length - 1] = { ...last, end };
    else out.push(nobody === undefined ? { start, end, userId, source } : { start, end, userId, source, nobody });
  }
  return out;
}

function nobodyPiece(start: number, end: number, nobody: NobodyReason): Piece {
  return { start, end, userId: null, source: 'layer', nobody };
}

/** Pieces of time with their holder, gapless over the asked range, plus the real bounds of what holds an instant. */
interface Engine {
  pieces(from: number, to: number): Piece[];
  /** Bounds of the rotation shift or override that covers t; null when nothing can be computed there. */
  bounds(t: number): Interval | null;
}

function nobodyEngine(reason: NobodyReason): Engine {
  return { pieces: (from, to) => (to > from ? [nobodyPiece(from, to, reason)] : []), bounds: () => null };
}

function mergeIntervals(intervals: readonly Interval[]): Interval[] {
  const out: Interval[] = [];
  for (const i of [...intervals].sort((x, y) => x.start - y.start)) {
    const last = out[out.length - 1];
    if (last && i.start <= last.end) out[out.length - 1] = { start: last.start, end: Math.max(last.end, i.end) };
    else out.push(i);
  }
  return out;
}

/** The time an engine is asked about: vacations and overrides outside it are left out when it is built. */
const ALL_TIME: Interval = { start: 0, end: MAX_INSTANT };

/** The merged vacations of some people inside a window: one pass over the stored list, shared by the engines that need it. */
type Away = ReadonlyMap<string, readonly Interval[]>;

function awayOf(s: Schedule, people: ReadonlySet<string>, window: Interval): Away {
  const raw = new Map<string, Interval[]>();
  for (const v of list(s.vacations)) {
    if (!(v.startsAt < window.end && v.endsAt > window.start) || !usableVacation(v) || !people.has(v.userId)) continue;
    const own = raw.get(v.userId) ?? [];
    own.push({ start: v.startsAt, end: v.endsAt });
    raw.set(v.userId, own);
  }
  const out = new Map<string, Interval[]>();
  for (const [userId, intervals] of raw) out.set(userId, mergeIntervals(intervals));
  return out;
}

/** The vacation edges of `people` (where who is away changes) and whether one of them is away at t (ends exclusive). */
function vacationIndex(away: Away, people: ReadonlySet<string>) {
  const edgeSet = new Set<number>();
  const own = new Map<string, { readonly starts: number[]; readonly ends: number[] }>();
  for (const userId of people) {
    const merged = away.get(userId);
    if (merged === undefined) continue;
    for (const i of merged) edgeSet.add(i.start).add(i.end);
    own.set(userId, { starts: merged.map((i) => i.start), ends: merged.map((i) => i.end) });
  }
  const edges = [...edgeSet].sort((x, y) => x - y);
  const onVacation = (userId: string, t: number): boolean => {
    const a = own.get(userId);
    return a !== undefined && (a.ends[upperBound(a.starts, t) - 1] ?? 0) > t;
  };
  return { edges, onVacation };
}

/** The rotation of one layer, vacations applied, overrides ignored. Everything it loops over has been validated. */
function layerEngine(s: Schedule, kind: LayerKind, zones: ZoneCache = new Map(), window: Interval = ALL_TIME, shared?: Away): Engine {
  const l = layerOf(s, kind);
  if (!l) return nobodyEngine(scheduleConfigProblems(s).length > 0 ? 'invalid_schedule' : 'no_layer');
  const anchor = parseDate(s.anchorDate);
  const handoffMs = parseClock(s.handoffTime);
  // Malformed schedule-level fields: the answer is "nobody (invalid_schedule)", never a guess.
  if (anchor === null || handoffMs === null || scheduleConfigProblems(s).length > 0) return nobodyEngine('invalid_schedule');
  if (!usableLayer(l)) return nobodyEngine('invalid_layer');

  const zone = zoneOf(s.timezone, zones);
  const members = l.members;
  const n = members.length;
  const starts = new Map<number, number>();
  const shiftStart = (k: number): number => {
    const known = starts.get(k);
    if (known !== undefined) return known;
    const t = localToUtcIn(zone, anchor + l.offsetDays + k * l.rotationDays, handoffMs);
    starts.set(k, t);
    return t;
  };
  const shiftIndexAt = (t: number): number => {
    let k = floorDiv(localDayNumber(t, zone) - anchor - l.offsetDays, l.rotationDays);
    while (shiftStart(k + 1) <= t) k++;
    while (shiftStart(k) > t) k--;
    return k;
  };

  const memberSet = new Set(members);
  const { edges, onVacation } = vacationIndex(shared ?? awayOf(s, memberSet, window), memberSet);
  const pieces = (from: number, to: number): Piece[] => {
    const out: Piece[] = [];
    if (to <= from) return out;
    let edge = upperBound(edges, from);
    let k = shiftIndexAt(from);
    for (let p = from; p < to; ) {
      const shiftEnd = shiftStart(k + 1);
      if (shiftEnd <= p) {
        k++; // also a shift of no length (a local day that does not exist)
        continue;
      }
      const nextEdge = edges[edge] ?? Infinity;
      const q = Math.min(to, shiftEnd, nextEdge);
      const first = mod(k, n);
      let who: string | null = null;
      // A member on vacation is skipped: the next one in rotation order who is free covers the piece.
      // The rotation itself is not shifted by a cover (Q-40 "does a cover shift the rotation" stays open).
      for (let j = 0; j < n && who === null; j++) {
        const m = members[(first + j) % n];
        if (m !== undefined && !onVacation(m, p)) who = m;
      }
      out.push({ ...(who === null ? nobodyPiece(p, q, 'all_on_vacation') : { start: p, end: q, userId: who, source: 'layer' }), shift: k });
      if (q === nextEdge) edge++;
      p = q;
    }
    return out;
  };
  const bounds = (t: number): Interval => {
    const k = shiftIndexAt(t);
    return { start: shiftStart(k), end: shiftStart(k + 1) };
  };
  return { pieces, bounds };
}

/** Who a layer puts on call over [from, to), vacations applied, overrides ignored. Gapless, merged. */
export function layerTimeline(s: Schedule, kind: LayerKind, from: number, to: number): Segment[] {
  assertRange(from, to);
  assertKind(kind);
  return mergePieces(layerEngine(s, kind).pieces(from, to));
}

/**
 * Order of overlapping overrides, manual and swap alike (Q-44): the one created later wins; created at the same instant,
 * the greater id, then the greater user id. A total order, so the result never depends on the input order.
 */
function byPriority(x: Override, y: Override): number {
  if (x.createdAt !== y.createdAt) return x.createdAt - y.createdAt;
  if (x.id !== y.id) return x.id < y.id ? -1 : 1;
  return x.userId < y.userId ? -1 : x.userId > y.userId ? 1 : 0;
}

/** The overrides that touch [from, to), in priority order (the last one wins), cut to the range. */
function rankedOverrides(s: Schedule, from: number, to: number) {
  return list(s.overrides)
    .filter((o) => o.endsAt > from && o.startsAt < to && usableOverride(o))
    .sort(byPriority)
    .map((o, rank) => ({ userId: o.userId, rank, a: Math.max(o.startsAt, from), b: Math.min(o.endsAt, to) }));
}
type Ranked = ReturnType<typeof rankedOverrides>;

/**
 * Overrides flattened to non-overlapping merged segments; only covered time is present. Cost: one sweep, no zone lookups. A vacation
 * (T-263) suspends the override of the person away, a swap too: an older override of someone free covers, else the layer does.
 * `away`: the vacations of the people of the overrides in the range, when the caller has read them already.
 */
function overrideSegments(s: Schedule, from: number, to: number, ranked: Ranked = rankedOverrides(s, from, to), away?: Away): Segment[] {
  if (to <= from || ranked.length === 0) return [];
  const opening = [...ranked].sort((x, y) => x.a - y.a);
  const closing = [...ranked].sort((x, y) => x.b - y.b);
  const people = new Set(ranked.map((r) => r.userId));
  const { edges, onVacation } = vacationIndex(away ?? awayOf(s, people, { start: from, end: to }), people);
  const points = [...new Set([...ranked.flatMap((i) => [i.a, i.b]), ...edges.filter((t) => t > from && t < to)])].sort((x, y) => x - y);
  const active: number[] = []; // ranks, ascending: the last one wins
  const out: Segment[] = [];
  let open = 0;
  let close = 0;
  points.forEach((p, i) => {
    for (let it = closing[close]; it !== undefined && it.b <= p; it = closing[++close]) active.splice(upperBound(active, it.rank) - 1, 1);
    for (let it = opening[open]; it !== undefined && it.a <= p; it = opening[++open]) active.splice(upperBound(active, it.rank), 0, it.rank);
    // A vacation suspends manual and swap overrides. An older available cover still wins over the base layer.
    let best;
    for (let k = active.length - 1; k >= 0; --k) {
      const candidate = ranked[active[k] ?? -1];
      if (candidate && !onVacation(candidate.userId, p)) {
        best = candidate;
        break;
      }
    }
    const q = points[i + 1];
    if (best && q !== undefined) out.push({ start: p, end: q, userId: best.userId, source: 'override' });
  });
  return mergePieces(out);
}

/** Overrides flattened to non-overlapping merged segments; only covered time is present. */
export function overrideTimeline(s: Schedule, from: number, to: number): Segment[] {
  assertRange(from, to);
  return overrideSegments(s, from, to);
}

/** The primary layer and the overrides together (Q-32: only it is overridden); it is computed only where no override covers it. */
function primaryEngine(s: Schedule, zones?: ZoneCache, window: Interval = ALL_TIME): Engine {
  // One pass over the stored vacations for the primary members and the people of the overrides together (T-263).
  const ranked = rankedOverrides(s, window.start, window.end);
  const primary = layerOf(s, 'primary');
  const people = new Set([...(primary && usableLayer(primary) ? primary.members : []), ...ranked.map((r) => r.userId)]);
  const away = awayOf(s, people, window);
  const base = layerEngine(s, 'primary', zones, window, away);
  const top = overrideSegments(s, window.start, window.end, ranked, away);
  const ends = top.map((o) => o.end);
  const pieces = (from: number, to: number): Piece[] => {
    const out: Piece[] = [];
    if (to <= from) return out;
    let cur = from;
    for (let i = upperBound(ends, from); i < top.length; i++) {
      const o = top[i];
      if (!o || o.start >= to) break;
      out.push(...base.pieces(cur, o.start));
      cur = Math.min(o.end, to);
      out.push({ ...o, start: Math.max(o.start, from), end: cur });
    }
    out.push(...base.pieces(cur, to));
    return out;
  };
  const bounds = (t: number): Interval | null => {
    const o = top[upperBound(ends, t)];
    return o && o.start <= t ? { start: o.start, end: o.end } : base.bounds(t);
  };
  return { pieces, bounds };
}

/** Cuts `own` wherever `other` has the same person; both are gapless over the same range. */
function splitBySamePerson(own: readonly Piece[], other: readonly Piece[], visit: (p: Piece, same: boolean) => void): void {
  let j = 0;
  for (const p of own) {
    for (let cur = p.start; cur < p.end; ) {
      while ((other[j]?.end ?? Infinity) <= cur) j++;
      const o = other[j];
      const end = Math.min(p.end, o?.end ?? p.end);
      visit({ ...p, start: cur, end }, p.userId !== null && o?.userId === p.userId);
      cur = end;
    }
  }
}

/** What is really on call in a layer: overrides applied and, for the reserve, `samePersonBothLayers`. */
function effectiveEngine(s: Schedule, kind: LayerKind): Engine {
  return kind === 'primary' ? primaryEngine(s) : reserveEngine(s, () => primaryEngine(s));
}

function reserveEngine(s: Schedule, primaryOf: () => Engine, zones?: ZoneCache, window: Interval = ALL_TIME): Engine {
  const own = layerEngine(s, 'secondary', zones, window);
  if (s.rules?.samePersonBothLayers !== 'forbid') return own;
  const primary = primaryOf();
  const pieces = (from: number, to: number): Piece[] => {
    const out: Piece[] = [];
    splitBySamePerson(own.pieces(from, to), primary.pieces(from, to), (p, same) => out.push(same ? nobodyPiece(p.start, p.end, 'same_as_primary') : p));
    return out;
  };
  return { pieces, bounds: (t) => own.bounds(t) };
}

/**
 * Who is really on call in a layer: overrides applied to the primary (Q-32: to it only), `samePersonBothLayers` to the reserve.
 */
export function effectiveTimeline(s: Schedule, kind: LayerKind, from: number, to: number): Segment[] {
  assertRange(from, to);
  assertKind(kind);
  return mergePieces(effectiveEngine(s, kind).pieces(from, to));
}

/** The final answer of R1: overrides over the primary layer. Gapless over [from, to). */
export function finalTimeline(s: Schedule, from: number, to: number): Segment[] {
  return effectiveTimeline(s, 'primary', from, to);
}

/**
 * Moments in [from, to) at which one person is primary and reserve (before `samePersonBothLayers` acts). Merged per person.
 */
export function sameInBothLayers(s: Schedule, from: number, to: number): { readonly userId: string; readonly start: number; readonly end: number }[] {
  assertRange(from, to);
  const out: { userId: string; start: number; end: number }[] = [];
  splitBySamePerson(layerEngine(s, 'secondary').pieces(from, to), primaryEngine(s).pieces(from, to), (p, same) => {
    if (!same || p.userId === null) return;
    const last = out[out.length - 1];
    if (last && last.end === p.start && last.userId === p.userId) last.end = p.end;
    else out.push({ userId: p.userId, start: p.start, end: p.end });
  });
  return out;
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

/** Critical-only windows of a layer as wall-clock times, parsed once. Empty when the schedule cannot be computed. */
function clockWindows(s: Schedule, kind: LayerKind): { readonly from: number; readonly to: number }[] {
  const l = layerOf(s, kind);
  if (!l || scheduleConfigProblems(s).length > 0) return [];
  return list(l.restrictions)
    .slice(0, MAX_RESTRICTIONS)
    .filter(usableRestriction)
    .flatMap((r) => {
      const from = parseClock(r.from);
      const to = parseClock(r.to, true);
      return from === null || to === null ? [] : [{ from, to }];
    });
}

function criticalOnly(windows: readonly { readonly from: number; readonly to: number }[], zone: Zone, from: number, to: number): Interval[] {
  if (windows.length === 0 || to <= from) return [];
  const raw: Interval[] = [];
  const firstDay = localDayNumber(from, zone) - 1;
  const lastDay = localDayNumber(to, zone);
  for (const { from: f, to: e } of windows) {
    for (let d = firstDay; d <= lastDay; d++) {
      const start = localToUtcIn(zone, d, f);
      const end = localToUtcIn(zone, f < e ? d : d + 1, e);
      const a = Math.max(start, from);
      const b = Math.min(end, to);
      if (b > a) raw.push({ start: a, end: b });
    }
  }
  return mergeIntervals(raw);
}

/**
 * Intervals of the layer in which only critical pages are allowed, merged, clipped to [from, to).
 * Window edges are wall-clock times resolved like handoffs: a time that happens twice means its first occurrence,
 * a time that does not exist means the instant after the gap. `onCallAt` is defined through this function,
 * so the two can never disagree.
 */
export function criticalOnlyIntervals(s: Schedule, kind: LayerKind, from: number, to: number): Interval[] {
  assertRange(from, to);
  assertKind(kind);
  return criticalOnly(clockWindows(s, kind), zoneOf(s.timezone, new Map()), from, to);
}

export interface OnCall {
  readonly userId: string | null;
  readonly source: 'override' | 'layer';
  readonly nobody?: NobodyReason;
  /** Only critical pages go to this person right now (a layer restriction; overrides are never restricted). */
  readonly criticalOnly: boolean;
}

/** Who is on call at t in the given layer, overrides applied as `effectiveTimeline` does. For many instants use `onCallLookup`. */
export function onCallAt(s: Schedule, t: number, kind: LayerKind = 'primary'): OnCall {
  assertInstant(t, 't');
  return onCallLookup(s, t, t)(t, kind);
}

/**
 * The same answers for any number of instants of [from, to]: the schedule is prepared once (per layer, on first use) and
 * only with the vacations and overrides of that range. `zones` lets several schedules share what is known about a zone.
 * It covers ONE computation only: the lookup holds the schedule as it was when it was made, so it must not be kept across
 * requests or timer runs (an edited schedule, override or vacation would not reach it). Make a new one for the next question.
 */
export function onCallLookup(s: Schedule, from: number, to: number, zones: ZoneCache = new Map()): (t: number, kind?: LayerKind) => OnCall {
  assertRange(from, to);
  const window: Interval = { start: from, end: to + 1 };
  const once = <T>(make: () => T): (() => T) => {
    let made: { readonly value: T } | null = null;
    return () => (made ??= { value: make() }).value;
  };
  const primary = once(() => primaryEngine(s, zones, window));
  const layers = {
    primary: { engine: primary, windows: once(() => clockWindows(s, 'primary')) },
    secondary: { engine: once(() => reserveEngine(s, primary, zones, window)), windows: once(() => clockWindows(s, 'secondary')) },
  };
  return (t, kind = 'primary') => {
    if (!isIntIn(t, from, to)) throw new OnCallError('bad_instant', 't');
    assertKind(kind);
    const layer = layers[kind];
    const seg = layer.engine().pieces(t, t + 1)[0] ?? nobodyPiece(t, t + 1, 'invalid_schedule');
    const restricted = seg.source === 'layer' && seg.userId !== null && criticalOnly(layer.windows(), zoneOf(s.timezone, zones), t, t + 1).length > 0;
    return seg.nobody === undefined
      ? { userId: seg.userId, source: seg.source, criticalOnly: restricted }
      : { userId: seg.userId, source: seg.source, nobody: seg.nobody, criticalOnly: restricted };
  };
}

export function pagesAllowed(who: OnCall, severity: Severity): boolean {
  if (!isSeverity(severity)) throw new OnCallError('bad_option', 'severity');
  return who.userId !== null && (!who.criticalOnly || severity === 'critical');
}

/**
 * One shift of one person with its real bounds. A shift and an override of the same person that touch are one run;
 * a handoff always ends a run, also when the same person continues (a rotation of one member, a cover followed by
 * the own shift). So the bounds never depend on the window that was asked for.
 */
export interface Run {
  readonly userId: string;
  readonly start: number;
  readonly end: number;
}

function joined(p: Piece, q: Piece): boolean {
  return p.userId !== null && p.userId === q.userId && p.end === q.start && (p.shift === undefined || q.shift === undefined || p.shift === q.shift);
}

/** A run as the window shows it: its pieces, the first and the last one possibly clipped. */
interface ClippedRun {
  readonly userId: string;
  readonly head: Piece;
  readonly tail: Piece;
}

function clippedRuns(engine: Engine, from: number, to: number): ClippedRun[] {
  const out: ClippedRun[] = [];
  for (const p of engine.pieces(from, to)) {
    const last = out[out.length - 1];
    if (last && joined(last.tail, p)) out[out.length - 1] = { ...last, tail: p };
    else if (p.userId !== null) out.push({ userId: p.userId, head: p, tail: p });
  }
  return out;
}

/** Each step back crosses one shift or one override; two shifts in a row end the run, so the steps are bounded by the overrides. */
function realStart(engine: Engine, head: Piece): number {
  for (let cur = head; ; ) {
    const b = engine.bounds(cur.start - 1);
    const before = b ? engine.pieces(b.start, cur.start) : [];
    let i = before.length - 1;
    for (let p = before[i]; p && joined(p, cur); p = before[--i]) cur = p;
    if (i >= 0 || before.length === 0) return cur.start;
  }
}

function realEnd(engine: Engine, tail: Piece): number {
  for (let cur = tail; ; ) {
    const b = engine.bounds(cur.end);
    const after = b ? engine.pieces(cur.end, b.end) : [];
    let i = 0;
    for (let p = after[i]; p && joined(cur, p); p = after[++i]) cur = p;
    if (i < after.length || after.length === 0) return cur.end;
  }
}

/** Only a run that touches an edge of the window [from, to) can be clipped by it, so only such a run is extended. */
function unclip(engine: Engine, r: ClippedRun, from: number, to: number): Run {
  return {
    userId: r.userId,
    start: r.head.start === from ? realStart(engine, r.head) : r.head.start,
    end: r.tail.end === to ? realEnd(engine, r.tail) : r.tail.end,
  };
}

/**
 * First shift of the user that starts strictly after `after` and before `after + horizonMs`, with its real end
 * (also when the end lies beyond the horizon), else null.
 */
export function nextShift(s: Schedule, userId: string, after: number, horizonMs: number, kind: LayerKind = 'primary'): Run | null {
  assertInstant(after, 'after');
  assertKind(kind);
  if (!isIntIn(horizonMs, 0, MAX_RANGE_MS)) throw new OnCallError('bad_duration', 'horizonMs');
  const engine = effectiveEngine(s, kind);
  const found = clippedRuns(engine, after, after + horizonMs).find((r) => r.userId === userId && r.head.start > after);
  return found ? unclip(engine, found, after, after + horizonMs) : null;
}

function assertLead(leadMs: number): void {
  if (!isIntIn(leadMs, MIN_REMINDER_LEAD_MS, MAX_REMINDER_LEAD_MS)) throw new OnCallError('bad_duration', 'leadMs');
}

export interface Reminder {
  readonly userId: string;
  readonly shiftStart: number;
  /** When the reminder was due. In the past when the caller comes late; the shift itself has not begun. */
  readonly remindAt: number;
}

export interface RemindersDue {
  readonly reminders: readonly Reminder[];
  /** The part (since, until] of the window that was not looked at: shifts reminded of there have already begun. Null normally. */
  readonly skipped: { readonly since: number; readonly until: number } | null;
}

/**
 * Reminders whose time falls in (since, until]; a shift is announced `leadMs` (default 24 h) before it starts.
 * A shift that has begun by `until` is not announced, so an old `since` (a long outage, 0 on the first start) is clamped
 * to `until - leadMs` and the skipped part is reported. A shift created less than `leadMs` before its start has no moment
 * in the past windows: use `reminderForNewShift`.
 */
export function remindersDue(s: Schedule, since: number, until: number, leadMs: number = REMINDER_LEAD_MS, kind: LayerKind = 'primary'): RemindersDue {
  assertInstant(since, 'since');
  assertInstant(until, 'until');
  assertLead(leadMs);
  assertKind(kind);
  if (until < since) throw new OnCallError('bad_range', 'until');
  const first = Math.max(since, until - leadMs);
  const from = first + leadMs;
  const reminders = clippedRuns(effectiveEngine(s, kind), from, until + leadMs + 1)
    .filter((r) => r.head.start > from)
    .map((r) => ({ userId: r.userId, shiftStart: r.head.start, remindAt: r.head.start - leadMs }));
  return { reminders, skipped: first > since ? { since, until: first } : null };
}

/** For an override or swap created at `now`: the reminder to send, immediately when 24 h before the start has passed. Null for a shift that already began. */
export function reminderForNewShift(userId: string, shiftStart: number, now: number, leadMs: number = REMINDER_LEAD_MS): Reminder | null {
  assertInstant(shiftStart, 'shiftStart');
  assertInstant(now, 'now');
  assertLead(leadMs);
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

/** Data for an .ics/Google export: one event per run (see `Run`) that touches [from, to). */
export function calendarEvents(s: Schedule, from: number, to: number, userId?: string, kind: LayerKind = 'primary'): CalendarEvent[] {
  assertRange(from, to);
  assertKind(kind);
  const engine = effectiveEngine(s, kind);
  return clippedRuns(engine, from, to)
    .filter((r) => userId === undefined || r.userId === userId)
    .map((r) => unclip(engine, r, from, to))
    .map((g) => ({ uid: `${s.id}:${kind}:${g.userId}:${g.start}`, scheduleId: s.id, userId: g.userId, start: g.start, end: g.end }));
}
