// Suspicious sign-ups (BUSINESS_LOGIC 12): many companies from one address, hundreds of checks at once, port scanning. A flag is a
// mark for the operator panel (Q5 "подозрение: сканер"), never an automatic block. The decision is pure; the signals are counted by
// whoever has them (sign-up, check creation, the probes), and the flags are stored where the operator reads them (README.md: the
// table does not exist yet).
// Every threshold is open (not in the spec): no defaults, the caller states them.
import { addressKey } from '../../app/index.ts';

export const SIGNUP_FLAGS = ['many_companies_same_address', 'check_burst', 'port_scan', 'signals_invalid'] as const;
export type SignupFlag = (typeof SIGNUP_FLAGS)[number];

export interface AbuseThresholds {
  /** Companies created from one address key (IPv4 address, IPv6 /64) within the window that flag them all. */
  readonly companiesPerAddress: number;
  /** Checks a company created within its first window that flag it. */
  readonly checksInFirstWindow: number;
  /** Distinct targets (host and port) of one company refused by the address policy within the window that flag it. */
  readonly refusedTargets: number;
}

export interface SignupSignals {
  readonly companiesFromAddress: number;
  readonly checksInFirstWindow: number;
  readonly refusedTargets: number;
}

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function validThresholds(thresholds: AbuseThresholds): void {
  for (const key of ['companiesPerAddress', 'checksInFirstWindow', 'refusedTargets'] as const) {
    const value = thresholds[key];
    if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${key} must be a positive integer`);
  }
}

/**
 * The flags of a company. Reaching a threshold flags (`>=`). Signals that are not counts (NaN, negative, fractional, missing) are a
 * flag of their own, `signals_invalid`: an unknown is shown to the operator, never read as "clean".
 */
export function flagSignup(signals: SignupSignals, thresholds: AbuseThresholds): readonly SignupFlag[] {
  validThresholds(thresholds);
  const counts = [signals.companiesFromAddress, signals.checksInFirstWindow, signals.refusedTargets];
  if (!counts.every(isCount)) return ['signals_invalid'];
  const flags: SignupFlag[] = [];
  if (signals.companiesFromAddress >= thresholds.companiesPerAddress) flags.push('many_companies_same_address');
  if (signals.checksInFirstWindow >= thresholds.checksInFirstWindow) flags.push('check_burst');
  if (signals.refusedTargets >= thresholds.refusedTargets) flags.push('port_scan');
  return flags;
}

/**
 * The key sign-ups are grouped by: the same as the address rate limit (an IPv4 address, an IPv6 /64, an IPv4-mapped IPv6 address as
 * IPv4). Null for an address that cannot be read: such sign-ups are not grouped together (they would all look like one address).
 */
export function signupAddressKey(remote: string | undefined): string | null {
  const key = addressKey(remote);
  return key === 'unknown' ? null : key;
}
