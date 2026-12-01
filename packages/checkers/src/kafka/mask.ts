import { CheckFailure } from '../node/shared/failure.ts';

/** Steps of one run: both the mask and the group ids are texts of somebody else, and their product is the work. */
export const MAX_STEPS = 20_000_000;

/** `*` stands for any characters, everything else for itself. No regular expression. */
export function maskMatcher(rawMask: string, maxSteps: number = MAX_STEPS): (value: string) => boolean {
  const mask = rawMask.replace(/\*+/g, '*');
  let steps = 0;
  return (value) => {
    let m = 0;
    let v = 0;
    let star = -1;
    let mark = 0;
    while (v < value.length) {
      steps += 1;
      if (steps > maxSteps) throw new CheckFailure('too_large', { what: 'run', limit: 'mask' });
      if (mask[m] === '*') {
        star = m;
        mark = v;
        m += 1;
      } else if (m < mask.length && mask[m] === value[v]) {
        m += 1;
        v += 1;
      } else if (star >= 0) {
        m = star + 1;
        mark += 1;
        v = mark;
      } else {
        return false;
      }
    }
    if (mask[m] === '*') m += 1;
    return m === mask.length;
  };
}
