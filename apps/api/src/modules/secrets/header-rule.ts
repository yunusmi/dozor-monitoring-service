// The header rule of the cloud checkers: a secret that a check sends in an HTTP header must be a header value. It is asked when the
// secret is saved or rotated, so a rotation cannot silently refuse every run of the checks that use it (T-034 round 3).
import { type SecretInHeader, secretHeaderIssues } from '@dozor/checkers/cloud';

/**
 * Q-53 is open: whether a pasted secret keeps or loses its trailing line breaks in a header. Until it is answered the API takes the
 * strict reading: a value that the `exact` rule refuses is refused at save time. The worker (T-035) must read the same rule.
 */
export const SECRET_IN_HEADER: SecretInHeader = 'exact';

/** True when the value, behind its prefix, could not be sent as a header value. Never quotes the value. */
export function unusableInHeader(value: string, prefix: string, rule: SecretInHeader = SECRET_IN_HEADER): boolean {
  return secretHeaderIssues(value, prefix, rule).length > 0;
}
