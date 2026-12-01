export type LayerKind = 'primary' | 'secondary';
export type Severity = 'warning' | 'critical';

/** During the local window only critical pages go to the person on call. `to` may be "24:00"; from > to wraps midnight. */
export interface Restriction {
  readonly type: 'critical_only';
  readonly from: string;
  readonly to: string;
}

export interface Layer {
  readonly kind: LayerKind;
  readonly rotationDays: number;
  /** In rotation order. */
  readonly members: readonly string[];
  /** Shifts the handoff of this layer by whole days (the secondary layer lags the primary). */
  readonly offsetDays: number;
  readonly restrictions?: readonly Restriction[];
}

/** Replaces whoever the primary layer puts on call; the reserve layer is never overridden (Q-32). */
export interface Override {
  readonly id: string;
  /** 'swap' overrides come from an accepted swap request. The kind does not decide which of two overlapping overrides wins (Q-44). */
  readonly kind: 'manual' | 'swap';
  /** Creation instant. Of two overlapping overrides the one created later wins (Q-44, see schedule.ts). */
  readonly createdAt: number;
  readonly userId: string;
  readonly startsAt: number;
  readonly endsAt: number;
  readonly createdBy?: string;
}

/** A period (from the calendar) in which a member is skipped. */
export interface Vacation {
  readonly userId: string;
  readonly startsAt: number;
  readonly endsAt: number;
}

/**
 * Product decisions that are still open (Q-40). They have no default on purpose: every schedule says what it means,
 * and a missing or unknown value makes the schedule invalid.
 */
export interface ScheduleRules {
  /**
   * Q-40. Whether one person may be primary and reserve at the same moment. 'forbid' acts on the actual assignment
   * (vacations and overrides applied), not on who is listed where: at such a moment the reserve is an explicit nobody
   * ('same_as_primary'), and a swap that would produce it is refused. Being listed in both layers is fine.
   */
  readonly samePersonBothLayers: 'allow' | 'forbid';
}

export interface Schedule {
  readonly id: string;
  /** IANA zone; handoffs happen at its wall-clock time. */
  readonly timezone: string;
  /** ISO weekday (Q-32): 1 = Monday .. 7 = Sunday. */
  readonly handoffDow: number;
  /** "HH:MM" or "HH:MM:SS" local. */
  readonly handoffTime: string;
  /**
   * Q-32: local date "YYYY-MM-DD" of the first shift of the rotation (member 0 starts there). Required;
   * its weekday must be `handoffDow` (validation error otherwise).
   */
  readonly anchorDate: string;
  readonly rules: ScheduleRules;
  readonly layers: readonly Layer[];
  readonly overrides: readonly Override[];
  readonly vacations: readonly Vacation[];
}

/**
 * invalid_schedule: zone, handoff time/day, anchor date or rules are malformed or inconsistent; the engine never guesses midnight or 1970.
 * same_as_primary: the reserve would be the primary person and the schedule forbids that.
 */
export type NobodyReason = 'no_layer' | 'invalid_layer' | 'invalid_schedule' | 'all_on_vacation' | 'same_as_primary';

/** Half-open [start, end), epoch ms. userId null = nobody is on call (see `nobody`). */
export interface Segment {
  readonly start: number;
  readonly end: number;
  readonly userId: string | null;
  readonly source: 'override' | 'layer';
  readonly nobody?: NobodyReason;
}

export interface Interval {
  readonly start: number;
  readonly end: number;
}
