// GET /me/devices (T-392): a stored row as the contract Device. The database side (only my devices, removal, audit) is me.integration.ts.
import { describe, expect, it } from 'vitest';
import { Device } from '@dozor/contracts/me';
import { ApiError } from '../../app/index.ts';
import { deviceAnswer } from './devices.ts';

const ID = '0193b3a0-0000-7000-8000-0000000000d1';
const row = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: ID,
  platform: 'ios',
  critical_allowed: true,
  last_seen_at: new Date('2026-12-21T10:00:00.000Z'),
  ...over,
});

describe('deviceAnswer', () => {
  it('answers exactly the contract Device, the time as ISO', () => {
    const answer = deviceAnswer(row());
    expect(answer).toEqual({ id: ID, platform: 'ios', critical_allowed: true, last_seen_at: '2026-12-21T10:00:00.000Z' });
    expect(Device.strict().safeParse(answer).success).toBe(true);
  });

  it('takes every platform of the table, a time as text and no time at all', () => {
    expect(deviceAnswer(row({ platform: 'android', critical_allowed: false })).platform).toBe('android');
    expect(deviceAnswer(row({ platform: 'web' })).platform).toBe('web');
    expect(deviceAnswer(row({ last_seen_at: '2026-12-21T10:00:00Z' })).last_seen_at).toBe('2026-12-21T10:00:00.000Z');
    expect(deviceAnswer(row({ last_seen_at: null })).last_seen_at).toBeNull();
  });

  it('never carries the token, even when the row has one', () => {
    const answer = deviceAnswer(row({ push_token: 'ab'.repeat(32) }));
    expect(Object.keys(answer).sort()).toEqual(['critical_allowed', 'id', 'last_seen_at', 'platform']);
    expect(JSON.stringify(answer)).not.toContain('abab');
  });

  it.each([
    ['an unknown platform', { platform: 'blackberry' }],
    ['a platform in another case', { platform: 'IOS' }],
    ['no id', { id: undefined }],
    ['a numeric id', { id: 7 }],
    ['critical_allowed as text', { critical_allowed: 'true' }],
    ['critical_allowed missing', { critical_allowed: undefined }],
    ['a time that is no time', { last_seen_at: 'yesterday' }],
    ['an invalid date', { last_seen_at: new Date(Number.NaN) }],
    ['a number as time', { last_seen_at: 1_700_000_000_000 }],
  ])('fails closed (500) on %s', (_name, over) => {
    let caught: unknown = null;
    try {
      deviceAnswer(row(over));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ApiError);
    expect(caught instanceof ApiError ? caught.code : null).toBe('internal');
  });
});
