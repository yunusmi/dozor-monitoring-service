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

export interface Override {
  readonly id: string;
  /** 'swap' overrides come from an accepted swap request and always beat 'manual' ones (see overlap order in schedule.ts). */
  readonly kind: 'manual' | 'swap';
  /** Creation instant: the order of overlapping overrides needs it. */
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
 * Product decisions that are still open (Q-32, Q-40). They have no default on purpose: every schedule says what it means.
 */
export interface ScheduleRules {
  /** Q-32. 'sunday0': 0 = Sunday .. 6 = Saturday. 'iso': 1 = Monday .. 7 = Sunday. */
  readonly dowNumbering: 'sunday0' | 'iso';
  /** Q-32. Whether overrides replace only the primary layer or every layer. */
  readonly overridesApplyTo: 'primary' | 'all_layers';
  /** Q-40. Which of two overlapping manual overrides wins: the one created later or the shorter one. */
  readonly overlapWinner: 'newer' | 'narrower';
  /** Q-40. Whether one person may be in both the primary and the reserve layer (validation reports it when 'forbid'). */
  readonly samePersonBothLayers: 'allow' | 'forbid';
}

export interface Schedule {
  readonly id: string;
  /** IANA zone; handoffs happen at its wall-clock time. */
  readonly timezone: string;
  /** Numbered as `rules.dowNumbering` says. */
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

/** invalid_schedule: zone, handoff time/day or anchor date is malformed or inconsistent; the engine never guesses midnight or 1970. */
export type NobodyReason = 'no_layer' | 'invalid_layer' | 'invalid_schedule' | 'all_on_vacation';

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
