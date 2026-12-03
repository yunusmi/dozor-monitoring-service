export type OnCallErrorCode =
  | 'bad_instant' // not a safe integer within [0, MAX_INSTANT]
  | 'bad_range' // the end is before the start
  | 'range_too_long'
  | 'bad_duration'
  | 'bad_option' // a required choice (rule, mode, severity) is missing or unknown
  | 'bad_day'
  | 'bad_zone'
  | 'stale_policy'
  | 'invalid_policy' // a stored or given policy copy is malformed, or too large to be stored
  | 'bad_state';

/** The only error this domain throws. `field` names the argument; values never get into the message (they may be personal data). */
export class OnCallError extends Error {
  readonly code: OnCallErrorCode;
  readonly field: string;

  constructor(code: OnCallErrorCode, field: string) {
    super(`oncall: ${code} (${field})`);
    this.name = 'OnCallError';
    this.code = code;
    this.field = field;
  }
}
