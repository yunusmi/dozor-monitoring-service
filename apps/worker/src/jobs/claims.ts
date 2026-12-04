// Run claims: before a job runs, its key is claimed in Redis for the time of the run (SET NX PX). Two copies of one job (a redelivery
// while the first consumer still runs, a job published twice) never run at the same time. The claim is a guard against running twice;
// the guard against writing twice is the result writer in Postgres. A claim whose holder died expires after its time.
import type { Redis } from 'ioredis';

export interface RunClaims {
  /** True when this caller now holds the claim of `key` for `ttlMs`. */
  acquire(key: string, token: string, ttlMs: number): Promise<boolean>;
  /** Milliseconds the claim of `key` is still held (0 when free). */
  remainingMs(key: string): Promise<number>;
  /** Frees the claim if this caller still holds it. */
  release(key: string, token: string): Promise<void>;
}

// Compare-and-delete: a claim that expired and was taken by another consumer is never deleted by the old holder.
const RELEASE_SCRIPT = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end";

export function redisClaims(redis: Redis, prefix: string): RunClaims {
  const name = (key: string): string => `${prefix}run:${key}`;
  return {
    async acquire(key, token, ttlMs) {
      return (await redis.set(name(key), token, 'PX', Math.max(1, Math.ceil(ttlMs)), 'NX')) === 'OK';
    },
    async remainingMs(key) {
      const left = await redis.pttl(name(key));
      return left > 0 ? left : 0;
    },
    async release(key, token) {
      await redis.eval(RELEASE_SCRIPT, 1, name(key), token);
    },
  };
}

/** Claims in this process (unit tests). */
export function memoryClaims(now: () => number = Date.now): RunClaims {
  const held = new Map<string, { token: string; until: number }>();
  const live = (key: string): { token: string; until: number } | undefined => {
    const claim = held.get(key);
    if (claim !== undefined && claim.until <= now()) {
      held.delete(key);
      return undefined;
    }
    return claim;
  };
  return {
    acquire(key, token, ttlMs) {
      if (live(key) !== undefined) return Promise.resolve(false);
      held.set(key, { token, until: now() + ttlMs });
      return Promise.resolve(true);
    },
    remainingMs(key) {
      const claim = live(key);
      return Promise.resolve(claim === undefined ? 0 : claim.until - now());
    },
    release(key, token) {
      if (live(key)?.token === token) held.delete(key);
      return Promise.resolve();
    },
  };
}
