// What an error code is about. A failed result has only `ok: false`; whoever opens incidents has to know whether the target was
// judged at all. This file says what a code is about, not whether it alerts: that is an open question of the owner (Q-47).
import type { SharedErrorCode } from './run.ts';

// When in doubt it is the target: a wrong "not the target" is silence during an outage.
//
// target: the target, or the way to it, gave this result;
// own_limit: the checker stopped at a limit of its own (size, count, cost), the target may be fine;
// agent: the state of the agent (its clock, options, network policy, shutdown);
// configuration: the check is not configured in a way that can run (config, secrets);
// policy: nothing could be measured, and only an explicit policy of the caller calls that a failure.
export type CodeSubject = 'target' | 'own_limit' | 'agent' | 'configuration' | 'policy';
export type CodeSubjects<Code extends string> = Readonly<Record<Code, CodeSubject>>;

export const SHARED_CODE_SUBJECTS: CodeSubjects<SharedErrorCode> = {
  config_invalid: 'configuration',
  options_invalid: 'agent',
  timeout_invalid: 'agent',
  secret_missing: 'configuration',
  secret_invalid: 'configuration',
  network_denied: 'agent',
  address_invalid: 'agent',
  // a name that does not resolve is an outage of the target or of the agent's resolver; DialDecision carries no reason yet (T-071)
  dial_failed: 'target',
  dial_timeout: 'target',
  timeout: 'target',
  aborted: 'agent',
  connect_refused: 'target',
  connect_failed: 'target',
  tls_failed: 'target',
  tls_verify_failed: 'target',
  bad_response: 'target',
};

// The codes that do not judge the target.
export function notAVerdict<Code extends string>(subjects: CodeSubjects<Code>): ReadonlySet<Code> {
  const codes = new Set<Code>();
  for (const code in subjects) if (subjects[code] !== 'target') codes.add(code);
  return codes;
}

export const SHARED_NOT_A_VERDICT: ReadonlySet<SharedErrorCode> = notAVerdict(SHARED_CODE_SUBJECTS);
