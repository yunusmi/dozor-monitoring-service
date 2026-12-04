// In-memory counters of sign-in, keyed by a hash of the normalised email address (never the address itself):
//  - failures: 5 failed logins within 15 minutes lock the address for 15 minutes. It counts addresses WITH and WITHOUT an account
//    the same way, so a lock tells nothing about an account (Q-73, enumeration). Accounts also keep the count in user_credentials,
//    so their lock holds across processes and restarts; addresses without an account are counted per process only (README).
//  - cooldown: one mail per address per minute (resend, sign-up, reset), for every address alike.
// Separate from the address rate limit of the foundation (T-025 security review): a botnet with many addresses still meets this one.
// The tables are bounded; the oldest entries go first, like the rate limiter of the foundation.
import { createHash } from 'node:crypto';
import { AUTH_LIMITS } from './settings.ts';

const MAX_KEYS = 100_000;

export function emailKey(email: string): string {
  return createHash('sha256').update(`dozor/auth/email\n${email.trim().toLowerCase()}`).digest('base64url');
}

interface Failures {
  times: number[];
  lockedUntil: number;
}

export class LoginThrottle {
  readonly #entries = new Map<string, Failures>();

  /** Milliseconds of lock left for this address, or 0. */
  lockedFor(key: string, now: number): number {
    const entry = this.#entries.get(key);
    return entry === undefined ? 0 : Math.max(0, entry.lockedUntil - now);
  }

  /** Counts a failure; returns true when this one started a lock. */
  fail(key: string, now: number): boolean {
    let entry = this.#entries.get(key);
    if (entry === undefined) {
      if (this.#entries.size >= MAX_KEYS) this.#evict();
      entry = { times: [], lockedUntil: 0 };
    } else {
      this.#entries.delete(key);
    }
    this.#entries.set(key, entry);
    entry.times = entry.times.filter((at) => now - at < AUTH_LIMITS.failureWindowMs);
    entry.times.push(now);
    if (entry.times.length >= AUTH_LIMITS.maxFailures) {
      entry.times = [];
      entry.lockedUntil = now + AUTH_LIMITS.lockMs;
      return true;
    }
    return false;
  }

  /** A correct password: the failures of this address are forgotten. */
  succeed(key: string): void {
    const entry = this.#entries.get(key);
    if (entry !== undefined && entry.lockedUntil === 0) this.#entries.delete(key);
    else if (entry !== undefined) entry.times = [];
  }

  #evict(): void {
    const oldest = this.#entries.keys().next();
    if (oldest.done !== true) this.#entries.delete(oldest.value);
  }
}

export class MailCooldown {
  readonly #last = new Map<string, number>();

  /** Seconds until the next mail may go to this address, or 0 (and the send is counted now). */
  take(key: string, now: number): number {
    const last = this.#last.get(key);
    if (last !== undefined && now - last < AUTH_LIMITS.mailCooldownMs) return Math.ceil((last + AUTH_LIMITS.mailCooldownMs - now) / 1000);
    this.#last.delete(key);
    if (this.#last.size >= MAX_KEYS) {
      const oldest = this.#last.keys().next();
      if (oldest.done !== true) this.#last.delete(oldest.value);
    }
    this.#last.set(key, now);
    return 0;
  }
}
