import { jitterMs } from '@dozor/core/checks';
import { describe, expect, it } from 'vitest';
import { cloudEnvironments, cloudLocations, firstDueAt, gridAtOrBefore, planSlot, runKey } from './slots.ts';

const CHECK = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const T0 = Date.UTC(2026, 11, 4, 12, 0, 0);

const uuid = (n: number): string => `0190a1b2-c3d4-7e5f-8a9b-${n.toString(16).padStart(12, '0')}`;

describe('jitter and grid', () => {
  it('puts every slot of a check on its own grid, the same after a restart', () => {
    const offset = jitterMs(CHECK, 30);
    const first = firstDueAt(CHECK, 30, T0);
    expect(first).toBeGreaterThan(T0);
    expect(first - T0).toBeLessThanOrEqual(30_000);
    expect((first - offset) % 30_000).toBe(0);
    // A second process (or the same after a restart) computes exactly the same instant.
    expect(firstDueAt(CHECK, 30, T0)).toBe(first);
    expect(firstDueAt(CHECK, 30, T0 + 1)).toBe(first);
  });

  it('spreads checks of the same interval over the interval instead of bunching them', () => {
    const offsets = Array.from({ length: 1000 }, (_, i) => jitterMs(uuid(i), 30));
    const buckets = new Array<number>(10).fill(0);
    for (const offset of offsets) buckets[Math.floor(offset / 3_000)]! += 1;
    // 100 per bucket expected; a hash that bunched similar ids would leave buckets empty.
    for (const count of buckets) expect(count).toBeGreaterThan(60);
    // 1000 offsets in 30000 ms: about 17 equal pairs by chance (birthday bound), not hundreds.
    expect(new Set(offsets).size).toBeGreaterThan(950);
  });

  it('finds the latest grid point at or before an instant', () => {
    const point = firstDueAt(CHECK, 60, T0);
    expect(gridAtOrBefore(CHECK, 60, point)).toBe(point);
    expect(gridAtOrBefore(CHECK, 60, point + 59_999)).toBe(point);
    expect(gridAtOrBefore(CHECK, 60, point - 1)).toBe(point - 60_000);
  });
});

describe('planSlot', () => {
  const due = firstDueAt(CHECK, 30, T0);

  it('runs the due slot on time and is due again one interval later', () => {
    expect(planSlot(CHECK, 30, due, due)).toEqual({ slotAt: due, expiresAt: due + 30_000, nextDueAt: due + 30_000 });
    expect(planSlot(CHECK, 30, due, due + 29_999)).toEqual({ slotAt: due, expiresAt: due + 30_000, nextDueAt: due + 30_000 });
  });

  it('runs the latest grid point once after a long outage instead of catching up', () => {
    const now = due + 10 * 30_000 + 5_000;
    expect(planSlot(CHECK, 30, due, now)).toEqual({ slotAt: due + 300_000, expiresAt: due + 330_000, nextDueAt: due + 330_000 });
  });

  it('never schedules the next run at or before now', () => {
    for (const late of [0, 1, 29_999, 30_000, 30_001, 3_600_000]) {
      const plan = planSlot(CHECK, 30, due, due + late);
      expect(plan.nextDueAt).toBeGreaterThan(due + late);
      expect(plan.slotAt).toBeGreaterThanOrEqual(due);
      expect(plan.slotAt).toBeLessThanOrEqual(due + late);
    }
  });

  it('moves a check whose interval changed onto its new grid', () => {
    const plan = planSlot(CHECK, 120, due, due);
    expect(plan.slotAt).toBe(due);
    expect((plan.nextDueAt - jitterMs(CHECK, 120)) % 120_000).toBe(0);
  });
});

describe('keys, locations, environments', () => {
  it('makes one key per check, environment, location and slot', () => {
    expect(runKey(uuid(1), uuid(2), uuid(3), 'fra', 1_700_000_000_000)).toBe(
      `${uuid(1)}/${uuid(2)}/${uuid(3)}/fra/1700000000000`,
    );
    expect(runKey(uuid(1), uuid(2), uuid(3), 'fra', 1)).not.toBe(runKey(uuid(1), uuid(2), uuid(3), 'hel', 1));
  });

  it('keeps only cloud locations, in a fixed order', () => {
    expect(cloudLocations(['msk', `agent:${uuid(9)}`, 'fra'])).toEqual(['fra', 'msk']);
    expect(cloudLocations([])).toEqual([]);
  });

  it('runs the listed environments that are enabled and reachable from the cloud', () => {
    const rows = [
      { envId: uuid(1), addressVia: 'cloud' as const },
      { envId: uuid(2), addressVia: 'agent' as const },
      { envId: uuid(3), addressVia: 'cloud' as const },
    ];
    expect(cloudEnvironments(null, rows)).toEqual([uuid(1), uuid(3)]);
    expect(cloudEnvironments([uuid(3), uuid(2), uuid(4)], rows)).toEqual([uuid(3)]);
    expect(cloudEnvironments([uuid(1)], [])).toEqual([]);
  });
});
