// Suspicious sign-ups (BUSINESS_LOGIC 12): many companies from one address, hundreds of checks at once, port scanning. A flag is a
// mark for the operator panel (Q5 "подозрение: сканер"), never an automatic block. The decision is pure; the counts come from the
// aggregate stats_signup_signals of the operator database (T-197), the thresholds from the admin policy (policy.ts, the one place).
// What an operator marks is stored in abuse_flags (flags.ts); this decision is shown on read and never stored by itself.
import { SIGNUP_FLAGS as CONTRACT_FLAGS, type SignupFlag } from '@dozor/contracts/admin';
import { addressKey } from '../../app/index.ts';

export const SIGNUP_FLAGS = CONTRACT_FLAGS;
export type { SignupFlag };

export interface AbuseThresholds {
  /** Companies created from one address key (IPv4 address, IPv6 /64) within the window that flag them all. */
  readonly companiesPerAddress: number;
  /** Checks a company created within its first window that flag it. */
  readonly checksInFirstWindow: number;
  /** Distinct targets (host and port) of one company refused by the address policy within the window that flag it. */
  readonly refusedTargets: number;
}

export interface SignupSignals {
  /** Companies from the same address key, this one included; null when the address is not known (it is grouped with nobody). */
  readonly companiesFromAddress: number | null;
  readonly checksInFirstWindow: number;
  /** null: refused targets are not counted by this installation (no `port_scan` either way). */
  readonly refusedTargets: number | null;
}

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isCountOrNull = (value: unknown): boolean => value === null || isCount(value);

function validThresholds(thresholds: AbuseThresholds): void {
  for (const key of ['companiesPerAddress', 'checksInFirstWindow', 'refusedTargets'] as const) {
    const value = thresholds[key];
    if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${key} must be a positive integer`);
  }
}

/**
 * The flags of a company. Reaching a threshold flags (`>=`). A signal that is not a count (NaN, negative, fractional, missing; null
 * where null means nothing) is a flag of its own, `signals_invalid`: an unknown is shown to the operator, never read as "clean". A
 * known address counts at least its own company; anything below 1 there is invalid too.
 */
export function flagSignup(signals: SignupSignals, thresholds: AbuseThresholds): readonly SignupFlag[] {
  validThresholds(thresholds);
  const { companiesFromAddress, checksInFirstWindow, refusedTargets } = signals;
  if (!isCountOrNull(companiesFromAddress) || !isCount(checksInFirstWindow) || !isCountOrNull(refusedTargets)) return ['signals_invalid'];
  if (companiesFromAddress === 0) return ['signals_invalid'];
  const flags: SignupFlag[] = [];
  if (companiesFromAddress !== null && companiesFromAddress >= thresholds.companiesPerAddress) flags.push('many_companies_same_address');
  if (checksInFirstWindow >= thresholds.checksInFirstWindow) flags.push('check_burst');
  if (refusedTargets !== null && refusedTargets >= thresholds.refusedTargets) flags.push('port_scan');
  return flags;
}

/**
 * The key sign-ups are grouped by: the same as the address rate limit (an IPv4 address, an IPv6 /64, an IPv4-mapped IPv6 address as
 * IPv4); stats_signup_signals groups the same way in SQL. Null for an address that cannot be read: such sign-ups are not grouped.
 */
export function signupAddressKey(remote: string | undefined): string | null {
  const key = addressKey(remote);
  return key === 'unknown' ? null : key;
}
