// Test code only. Not a recommendation: the owner decides these (Q-59).
import type { OutcomeRules } from '../result.ts';

export const OUTCOMES: OutcomeRules = { denied: 'fail', partlyDenied: 'no_data', addressRefused: 'no_data', partlyUnreachable: 'no_data', overLimit: 'no_data', unsupported: 'no_data' };

/** Texts that look like an array index, whose unseeded hashes fall into few buckets of a V8 table. */
export const collidingNumbers = (count: number): readonly string[] => Array.from({ length: count }, (_v, i) => String(i * 65_536));

/** Small integers whose unseeded hash ends in the same bits. */
export function collidingIntegers(count: number, bits = 14): readonly number[] {
  const found: number[] = [];
  for (let k = 0; found.length < count; k += 1) {
    let h = k >>> 0;
    h = (~h + (h << 15)) >>> 0;
    h = (h ^ (h >>> 12)) >>> 0;
    h = (h + (h << 2)) >>> 0;
    h = (h ^ (h >>> 4)) >>> 0;
    h = Math.imul(h, 2057) >>> 0;
    h = (h ^ (h >>> 16)) >>> 0;
    if ((h & (2 ** bits - 1)) === 0) found.push(k);
  }
  return found;
}
