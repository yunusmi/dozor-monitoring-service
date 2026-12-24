import { describe, expect, it } from 'vitest';
import { deliveriesByChannel, percents, roundRate, runsPerMinute, sum } from './format';

describe('format helpers', () => {
  it('percents: whole percent of each part; nothing to share is null, not 0 %', () => {
    expect(percents([{ key: 'a', value: 61 }, { key: 'b', value: 39 }])).toEqual([{ key: 'a', percent: 61 }, { key: 'b', percent: 39 }]);
    expect(percents([{ key: 'a', value: 0 }])).toBeNull();
    expect(percents([])).toBeNull();
    expect(percents([{ key: 'a', value: 1 }, { key: 'b', value: 2 }])).toEqual([{ key: 'a', percent: 33 }, { key: 'b', percent: 67 }]);
  });

  it('deliveries are summed per channel over the statuses, largest first', () => {
    expect(
      deliveriesByChannel([
        { channel: 'email', status: 'sent', deliveries: 5 },
        { channel: 'push', status: 'sent', deliveries: 7 },
        { channel: 'email', status: 'failed', deliveries: 3 },
      ]),
    ).toEqual([{ key: 'email', value: 8 }, { key: 'push', value: 7 }]);
    expect(deliveriesByChannel([])).toEqual([]);
  });

  it('sums runs per minute and rounds to one decimal', () => {
    expect(runsPerMinute([{ region: 'ru', checks: 1, runsPerMinute: 0.2 }, { region: 'eu', checks: 1, runsPerMinute: 0.1 }])).toBeCloseTo(0.3);
    expect(roundRate(0.30000000000000004)).toBe(0.3);
    expect(roundRate(41000)).toBe(41000);
    expect(roundRate(0.04)).toBe(0.04);
    expect(roundRate(0)).toBe(0);
    expect(sum([])).toBe(0);
  });
});
