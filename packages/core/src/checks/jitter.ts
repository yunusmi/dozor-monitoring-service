// Deterministic scheduler offset: the same check id and interval always give the same offset in [0, interval).
function hash32(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  // murmur3 finalizer: similar ids (uuids differing in one char) must not land next to each other
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

export function jitterMs(checkId: string, intervalS: number): number {
  if (!Number.isFinite(intervalS) || intervalS <= 0) throw new RangeError('intervalS must be positive');
  return Math.floor((hash32(`${checkId}|${intervalS}`) / 4_294_967_296) * intervalS * 1000);
}

// First run slot strictly after `afterMs` on the grid `k * interval + jitter`.
export function nextRunAt(checkId: string, intervalS: number, afterMs: number): number {
  const intervalMs = intervalS * 1000;
  const offset = jitterMs(checkId, intervalS);
  return (Math.floor((afterMs - offset) / intervalMs) + 1) * intervalMs + offset;
}
