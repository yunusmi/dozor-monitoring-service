// The digest settings and the decision of the slot (T-328): the time boundary, DST in three zones, switched off, malformed fails closed.
import { describe, expect, it } from 'vitest';
import { INTERIM_DIGEST_POLICY } from '../../notifier/digest/params.ts';
import { decideDigest, type DigestSettings, localDate, readDigestSettings } from './settings.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const policy = { maxLateMs: 60 * MIN };
const at = (iso: string): number => Date.parse(iso);

const settings = (time: string, timezone: string, enabledAt = at('2020-01-01T00:00:00Z')): DigestSettings => ({
  time,
  timezone,
  sections: ['services', 'alerts'],
  enabledAtMs: enabledAt,
});

const row = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  enabled: true,
  send_time: '09:00',
  timezone: 'Europe/Moscow',
  sections: ['alerts', 'services'],
  enabled_at: new Date('2026-01-01T00:00:00Z'),
  ...over,
});

describe('readDigestSettings', () => {
  it('reads an enabled row with sections in canonical order', () => {
    expect(readDigestSettings(row())).toEqual({
      state: 'on',
      settings: { time: '09:00', timezone: 'Europe/Moscow', sections: ['services', 'alerts'], enabledAtMs: at('2026-01-01T00:00:00Z') },
    });
  });

  it('no row and a switched-off row are off, whatever else they hold', () => {
    expect(readDigestSettings(undefined)).toEqual({ state: 'off' });
    expect(readDigestSettings(row({ enabled: false, timezone: 'Mars/Base', enabled_at: null }))).toEqual({ state: 'off' });
  });

  it('fails closed on every malformed field and names it', () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ enabled: 'true' }, 'enabled'],
      [{ enabled: null }, 'enabled'],
      [{ send_time: '24:00' }, 'send_time'],
      [{ send_time: '9:00' }, 'send_time'],
      [{ send_time: null }, 'send_time'],
      [{ timezone: 'Mars/Base' }, 'timezone'],
      [{ timezone: '' }, 'timezone'],
      [{ sections: ['services', 'weather'] }, 'sections'],
      [{ sections: 'services' }, 'sections'],
      [{ sections: [1] }, 'sections'],
      [{ sections: Array.from({ length: 21 }, () => 'services') }, 'sections'],
      [{ enabled_at: null }, 'enabled_at'],
      [{ enabled_at: '2026-01-01' }, 'enabled_at'],
      [{ enabled_at: new Date(Number.NaN) }, 'enabled_at'],
    ];
    for (const [over, field] of cases) expect(readDigestSettings(row(over))).toEqual({ state: 'invalid', field });
  });
});

describe('decideDigest: the time boundary (Europe/Moscow, 09:00 = 06:00 UTC, no DST)', () => {
  const s = settings('09:00', 'Europe/Moscow');

  it('exactly at the send time: sent for the local date', () => {
    expect(decideDigest(s, at('2026-12-09T06:00:00Z'), policy)).toEqual({ send: true, slotAtMs: at('2026-12-09T06:00:00Z'), date: '2026-12-09' });
  });

  it('a minute before: yesterday is too late, today is not due yet', () => {
    expect(decideDigest(s, at('2026-12-09T05:59:00Z'), policy)).toEqual({ send: false, reason: 'late' });
    // switched on after yesterday's slot: nothing owed at all
    expect(decideDigest(settings('09:00', 'Europe/Moscow', at('2026-12-08T10:00:00Z')), at('2026-12-09T05:59:00Z'), policy)).toEqual({
      send: false,
      reason: 'not_due',
    });
  });

  it('switched on exactly at the slot: that slot is not owed; a millisecond before: it is', () => {
    expect(decideDigest(settings('09:00', 'Europe/Moscow', at('2026-12-09T06:00:00Z')), at('2026-12-09T06:00:00Z'), policy)).toEqual({
      send: false,
      reason: 'not_due',
    });
    expect(decideDigest(settings('09:00', 'Europe/Moscow', at('2026-12-09T05:59:59.999Z')), at('2026-12-09T06:00:00Z'), policy).send).toBe(true);
  });

  it('late by exactly maxLateMs is still sent, a millisecond more is not', () => {
    expect(decideDigest(s, at('2026-12-09T07:00:00Z'), policy)).toMatchObject({ send: true, date: '2026-12-09' });
    expect(decideDigest(s, at('2026-12-09T07:00:00.001Z'), policy)).toEqual({ send: false, reason: 'late' });
    expect(decideDigest(s, at('2026-12-09T07:00:00.001Z'), { maxLateMs: 2 * HOUR }).send).toBe(true);
  });

  it('Moscow keeps 06:00 UTC across the European DST change (2026-03-29)', () => {
    for (const day of ['2026-03-28', '2026-03-29', '2026-03-30', '2026-10-24', '2026-10-25', '2026-10-26']) {
      expect(decideDigest(s, at(`${day}T06:00:00Z`), policy)).toEqual({ send: true, slotAtMs: at(`${day}T06:00:00Z`), date: day });
      expect(decideDigest(s, at(`${day}T05:59:59.999Z`), policy).send).toBe(false);
    }
  });

  it('the policy and the clock must be numbers', () => {
    expect(() => decideDigest(s, at('2026-12-09T06:00:00Z'), { maxLateMs: Number.NaN })).toThrow(RangeError);
    expect(() => decideDigest(s, at('2026-12-09T06:00:00Z'), { maxLateMs: -1 })).toThrow(RangeError);
    expect(decideDigest(s, Number.NaN, policy)).toEqual({ send: false, reason: 'invalid' });
    expect(INTERIM_DIGEST_POLICY.maxLateMs).toBe(60 * MIN);
  });
});

describe('decideDigest across DST changes', () => {
  it('Europe/Berlin, 09:00: 08:00 UTC before the spring change, 07:00 UTC after', () => {
    const s = settings('09:00', 'Europe/Berlin');
    expect(decideDigest(s, at('2026-03-28T08:00:00Z'), policy)).toMatchObject({ send: true, date: '2026-03-28' });
    expect(decideDigest(s, at('2026-03-29T06:59:00Z'), policy).send).toBe(false);
    expect(decideDigest(s, at('2026-03-29T07:00:00Z'), policy)).toEqual({ send: true, slotAtMs: at('2026-03-29T07:00:00Z'), date: '2026-03-29' });
  });

  it('Europe/Berlin, 02:30 on the spring-forward day (a gap): sent at 03:00 local, once', () => {
    const s = settings('02:30', 'Europe/Berlin');
    expect(decideDigest(s, at('2026-03-29T00:59:59Z'), policy).send).toBe(false);
    expect(decideDigest(s, at('2026-03-29T01:00:00Z'), policy)).toEqual({ send: true, slotAtMs: at('2026-03-29T01:00:00Z'), date: '2026-03-29' });
  });

  it('Europe/Berlin, 02:30 on the fall-back day (an overlap): the first occurrence; the second one is the same date, so the same key', () => {
    const s = settings('02:30', 'Europe/Berlin');
    const first = decideDigest(s, at('2026-10-25T00:30:00Z'), policy);
    expect(first).toEqual({ send: true, slotAtMs: at('2026-10-25T00:30:00Z'), date: '2026-10-25' });
    // 01:30 UTC is 02:30 CET again: no new slot, the first one is still the latest (and its date is the key of the once-only send)
    expect(decideDigest(s, at('2026-10-25T01:30:00Z'), policy)).toEqual(first);
    expect(decideDigest(s, at('2026-10-25T01:30:00.001Z'), policy)).toEqual({ send: false, reason: 'late' });
  });

  it('America/New_York, 09:00: 14:00 UTC before the spring change, 13:00 UTC after; back to 14:00 after the fall change', () => {
    const s = settings('09:00', 'America/New_York');
    expect(decideDigest(s, at('2026-03-07T14:00:00Z'), policy)).toMatchObject({ send: true, date: '2026-03-07' });
    expect(decideDigest(s, at('2026-03-08T12:59:00Z'), policy).send).toBe(false);
    expect(decideDigest(s, at('2026-03-08T13:00:00Z'), policy)).toMatchObject({ send: true, date: '2026-03-08' });
    expect(decideDigest(s, at('2026-11-01T13:00:00Z'), policy).send).toBe(false);
    expect(decideDigest(s, at('2026-11-01T14:00:00Z'), policy)).toMatchObject({ send: true, date: '2026-11-01' });
  });

  it('the key is the local date, not the UTC date', () => {
    // 00:30 in Moscow is 21:30 UTC of the day before
    const s = settings('00:30', 'Europe/Moscow');
    expect(decideDigest(s, at('2026-12-08T21:30:00Z'), policy)).toMatchObject({ send: true, date: '2026-12-09' });
    expect(localDate(at('2026-12-08T21:30:00Z'), 'Europe/Moscow')).toBe('2026-12-09');
    expect(localDate(at('2026-12-08T21:30:00Z'), 'UTC')).toBe('2026-12-08');
  });
});
