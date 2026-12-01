export type SloErrorCode =
  | 'invalid_input'
  | 'unknown_severity'
  | 'unknown_state'
  | 'invalid_policy'
  | 'target_without_budget'
  | 'unaligned_period'
  | 'nonexistent_local_day';

/** Typed error of the domain. Extends RangeError so callers may catch either. */
export class SloError extends RangeError {
  readonly code: SloErrorCode;

  constructor(code: SloErrorCode, message: string) {
    super(message);
    this.name = 'SloError';
    this.code = code;
  }
}

export function invalid(message: string): SloError {
  return new SloError('invalid_input', message);
}

export function assertFinite(value: number, name: string): void {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw invalid(`${name} must be a finite number`);
}

/** Counters must be exact: safe integers only. */
export function assertCounts(good: number, total: number): void {
  if (!Number.isSafeInteger(good) || !Number.isSafeInteger(total) || good < 0 || good > total) {
    throw invalid('counts must be safe integers with 0 <= good <= total');
  }
}
