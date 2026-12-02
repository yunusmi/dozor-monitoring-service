import type { CheckError } from '@dozor/core/checks';
import type { Clock } from './clock.ts';
import type { Dialer } from './dialer.ts';
import type { DnsTransport } from './dns-transport.ts';
import type { NetworkPolicy } from './policy.ts';

// Everything a probe uses from the outside. No part has a default.
export interface ProbeEnv {
  readonly clock: Clock;
  readonly dns: DnsTransport;
  readonly dialer: Dialer;
  readonly policy: NetworkPolicy;
  // Families to connect to, in the order of preference. All answers are checked against the policy in any case.
  readonly families: readonly (4 | 6)[];
  // true: a name that resolves to a forbidden address looks exactly like a name that does not exist, so a check cannot be
  // used to ask which names the internal resolver knows. false: the refusal is shown.
  readonly hideForbiddenNames: boolean;
  // Certificate authorities of HTTPS and SSL checks.
  readonly trust: { readonly kind: 'system' } | { readonly kind: 'custom'; readonly ca: readonly string[] };
}

// Milliseconds; null: the phase did not happen or did not finish.
export interface Phases {
  readonly dns: number | null;
  readonly tcp: number | null;
  readonly tls: number | null;
  readonly ttfb: number | null;
}

export type RefusalReason =
  | 'config_invalid'
  | 'url_invalid'
  | 'scheme_forbidden'
  | 'credentials_in_url'
  | 'host_invalid'
  | 'port_forbidden'
  | 'address_forbidden'
  | 'redirect_downgrade';

// The policy or the configuration forbids the probe. Never a success.
export interface Refusal {
  readonly kind: 'refused';
  readonly ok: false;
  readonly reason: RefusalReason;
  // 0: the configuration itself; n: the n-th redirect
  readonly hop: number;
  readonly error: CheckError;
}

// The caller aborted: not a result of the monitored service, must not be stored as a failure.
export interface Cancelled {
  readonly kind: 'cancelled';
}

// No usable answer from the service. `error.text` is the literal text of BUSINESS_LOGIC 3 where there is one.
export interface Failure {
  readonly kind: 'failed';
  readonly ok: false;
  readonly cause: 'timeout' | 'network_error';
  readonly code: string | null;
  // false: the probe failed, not the target (PROBE_FAULT_CODES); the caller stores no_data rather than a failure
  readonly judgesTarget: boolean;
  readonly error: CheckError;
  readonly latencyMs: number;
  readonly phases: Phases;
}
