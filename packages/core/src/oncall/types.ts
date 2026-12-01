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

export interface Schedule {
  readonly id: string;
  /** IANA zone; handoffs happen at its wall-clock time. */
  readonly timezone: string;
  /** 0 = Sunday ... 6 = Saturday (JS convention). */
  readonly handoffDow: number;
  /** "HH:MM" local. */
  readonly handoffTime: string;
  /**
   * Local date "YYYY-MM-DD" of the first shift of the rotation (member 0 starts there).
   * Without it the first `handoffDow` on or after 1970-01-01 is used, which is stable but arbitrary.
   */
  readonly anchorDate?: string;
  readonly layers: readonly Layer[];
  readonly overrides: readonly Override[];
  readonly vacations: readonly Vacation[];
}

export type NobodyReason = 'no_layer' | 'invalid_layer' | 'all_on_vacation';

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
