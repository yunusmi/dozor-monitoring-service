import { describe, expect, expectTypeOf, it } from 'vitest';
import type { NobodyReason } from '@dozor/core/oncall';
import { NOBODY_REASONS, TimelineSegment } from './index.ts';

describe('nobody reasons of a timeline segment', () => {
  it('are exactly the NobodyReason of @dozor/core/oncall', () => {
    expectTypeOf<(typeof NOBODY_REASONS)[number]>().toEqualTypeOf<NobodyReason>();
    expect(new Set(NOBODY_REASONS).size).toBe(NOBODY_REASONS.length);
  });

  it('a reserve that would be the primary person (Q-40) is a valid segment', () => {
    const segment = { user_id: null, nobody: 'same_as_primary', starts_at: '2026-12-01T00:00:00Z', ends_at: '2026-12-02T00:00:00Z', source: 'layer' };
    expect(TimelineSegment.safeParse(segment).success).toBe(true);
    expect(TimelineSegment.safeParse({ ...segment, nobody: 'on_strike' }).success).toBe(false);
  });
});
