// The days of a page in its time zone (T-274): calendar dates of the zone, bounds at its midnights, 23 and 25 hour days at the clock
// changes, a midnight the clock jumps over, bounded length.
import { PublicComponent } from '@dozor/contracts/public';
import { describe, expect, it } from 'vitest';
import { addDays, calendarOf, dayStart, localDate, zoneOrNull } from './days.ts';
import { buildComponents, checkFeedParams, FEED_PARAMS, type FeedPage, type FeedRows, PublicFeed } from './feed.ts';

const HOUR = 3_600_000;
const at = (iso: string): number => new Date(iso).getTime();
const lengths = (bounds: readonly Date[]): number[] => bounds.slice(1).map((b, i) => (b.getTime() - (bounds[i]?.getTime() ?? 0)) / HOUR);

describe('time zone of the days', () => {
  it('zoneOrNull: IANA names (canonical case), anything else is null', () => {
    expect(zoneOrNull('Europe/Moscow')).toBe('Europe/Moscow');
    expect(zoneOrNull('europe/berlin')).toBe('Europe/Berlin');
    expect(zoneOrNull('UTC')).toBe('UTC');
    for (const bad of ['Nowhere/City', '', ' ', '+03:00', '-05:00', 'x'.repeat(65), null, undefined, 3, {}, 'Europe/Berlin\n']) {
      expect(zoneOrNull(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it('localDate: the date the zone shows, not the UTC one', () => {
    expect(localDate(at('2026-12-05T23:30:00Z'), 'UTC')).toBe('2026-12-05');
    expect(localDate(at('2026-12-05T23:30:00Z'), 'Europe/Berlin')).toBe('2026-12-06');
    expect(localDate(at('2026-12-05T02:00:00Z'), 'America/New_York')).toBe('2026-12-04');
    expect(localDate(at('2026-12-05T18:29:00Z'), 'Asia/Kolkata')).toBe('2026-12-05');
    expect(localDate(at('2026-12-05T18:30:00Z'), 'Asia/Kolkata')).toBe('2026-12-06');
  });

  it('addDays: calendar arithmetic across months, years and a leap day', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2028-03-01', -1)).toBe('2028-02-29');
    expect(addDays('2026-12-05', -89)).toBe('2026-09-07');
    expect(() => addDays('2026-02-30', 1)).toThrow();
    expect(() => addDays('5 Dec', 1)).toThrow();
  });

  it('dayStart: the local midnight, exactly at it', () => {
    expect(dayStart('2026-12-05', 'UTC')).toBe(at('2026-12-05T00:00:00Z'));
    expect(dayStart('2026-12-05', 'Europe/Berlin')).toBe(at('2026-12-04T23:00:00Z'));
    expect(dayStart('2026-07-05', 'Europe/Berlin')).toBe(at('2026-07-04T22:00:00Z'));
    expect(dayStart('2026-12-05', 'Asia/Kolkata')).toBe(at('2026-12-04T18:30:00Z'));
    expect(dayStart('2026-12-05', 'Pacific/Kiritimati')).toBe(at('2026-12-04T10:00:00Z'));
    expect(dayStart('2026-12-05', 'Pacific/Pago_Pago')).toBe(at('2026-12-05T11:00:00Z'));
  });

  it('DST: the spring day has 23 hours and the autumn day 25 (Berlin), the neighbours 24', () => {
    const spring = calendarOf(new Date('2026-03-31T12:00:00Z'), 'Europe/Berlin', 4);
    expect(spring.dates).toEqual(['2026-03-28', '2026-03-29', '2026-03-30', '2026-03-31']);
    expect(lengths(spring.bounds)).toEqual([24, 23, 24, 24]);
    const autumn = calendarOf(new Date('2026-10-26T12:00:00Z'), 'Europe/Berlin', 3);
    expect(autumn.dates).toEqual(['2026-10-24', '2026-10-25', '2026-10-26']);
    expect(lengths(autumn.bounds)).toEqual([24, 25, 24]);
    // New York changes at 02:00 local, on other dates
    expect(lengths(calendarOf(new Date('2026-03-09T12:00:00Z'), 'America/New_York', 2).bounds)).toEqual([23, 24]);
    expect(lengths(calendarOf(new Date('2026-11-02T12:00:00Z'), 'America/New_York', 2).bounds)).toEqual([25, 24]);
  });

  it('a midnight the clock jumps over (Santiago, first Sunday of September): the day starts when it is first shown', () => {
    const start = dayStart('2026-09-06', 'America/Santiago');
    expect(localDate(start, 'America/Santiago')).toBe('2026-09-06');
    expect(localDate(start - 60_000, 'America/Santiago')).toBe('2026-09-05');
    const days = calendarOf(new Date('2026-09-08T12:00:00Z'), 'America/Santiago', 4);
    expect(lengths(days.bounds)).toEqual([24, 23, 24, 24]);
  });

  it('every bound is the first minute of its date, and the bounds never go back (a year of Berlin, Kolkata, Lord Howe)', () => {
    for (const zone of ['Europe/Berlin', 'Asia/Kolkata', 'Australia/Lord_Howe', 'America/Havana']) {
      for (const now of ['2026-04-15T12:00:00Z', '2026-07-15T12:00:00Z', '2026-10-15T12:00:00Z', '2027-01-15T12:00:00Z']) {
        const days = calendarOf(new Date(now), zone, 90);
        expect(days.dates).toHaveLength(90);
        expect(days.bounds).toHaveLength(91);
        days.dates.forEach((date, i) => {
          const start = days.bounds[i]?.getTime() ?? Number.NaN;
          expect(localDate(start, zone), `${zone} ${date}`).toBe(date);
          expect(localDate(start - 60_000, zone) < date, `${zone} ${date}`).toBe(true);
        });
        for (const hours of lengths(days.bounds)) {
          expect(hours).toBeGreaterThanOrEqual(23);
          expect(hours).toBeLessThanOrEqual(25);
        }
      }
    }
  });

  it('calendarOf: today is the date of the zone; the last bound is the start of tomorrow, exactly', () => {
    const late = new Date('2026-12-05T20:00:00Z');
    const tokyo = calendarOf(late, 'Asia/Tokyo', 90);
    expect(tokyo.dates.at(-1)).toBe('2026-12-06');
    expect(tokyo.dates[0]).toBe('2026-09-08');
    expect(tokyo.bounds.at(-1)?.toISOString()).toBe('2026-12-06T15:00:00.000Z');
    expect(calendarOf(late, 'UTC', 90).dates.at(-1)).toBe('2026-12-05');
    // exactly at a midnight the new day has begun
    expect(calendarOf(new Date('2026-12-04T23:00:00Z'), 'Europe/Berlin', 1).dates).toEqual(['2026-12-05']);
    expect(calendarOf(new Date('2026-12-04T22:59:59.999Z'), 'Europe/Berlin', 1).dates).toEqual(['2026-12-04']);
  });

  it('calendarOf refuses unbounded or malformed input', () => {
    const now = new Date('2026-12-05T12:00:00Z');
    for (const days of [0, -1, 91, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) expect(() => calendarOf(now, 'UTC', days), String(days)).toThrow();
    expect(() => calendarOf(now, 'Nowhere/City', 90)).toThrow();
    expect(() => calendarOf(new Date(Number.NaN), 'UTC', 90)).toThrow();
  });

  it('a feed checks its parameters when it is built (M-7), not on a request', () => {
    expect(new PublicFeed().params).toBe(FEED_PARAMS);
    for (const historyDays of [0, 91, 1.5, Number.NaN]) expect(() => new PublicFeed({ ...FEED_PARAMS, historyDays }), String(historyDays)).toThrow(TypeError);
    expect(() => checkFeedParams({ ...FEED_PARAMS, dayZone: 'page' as 'utc' })).toThrow(TypeError);
    expect(() => checkFeedParams({ ...FEED_PARAMS, maxUpdates: Number.NaN })).toThrow(TypeError);
    expect(checkFeedParams({ ...FEED_PARAMS, historyDays: 1, dayZone: 'utc' }).historyDays).toBe(1);
  });

  it('the components follow the calendar of the rows: Tokyo shows the 6th as today while UTC is still on the 5th', () => {
    const now = new Date('2026-12-05T20:00:00Z');
    const S = '018f0000-0000-7000-8000-0000000000a1';
    const page: FeedPage = { id: '018f0000-0000-7000-8000-000000000001', name: 'Acme', components: [{ id: '018f0000-0000-7000-8000-0000000000b1', name: 'API', serviceIds: [S] }] };
    const rows: FeedRows = {
      openIncidents: [],
      maintenance: [],
      updates: [],
      incidents: new Map(),
      calendar: calendarOf(now, 'Asia/Tokyo', FEED_PARAMS.historyDays),
      days: new Map([[S, [{ date: '2026-12-06', valid: 10, failed: 5, latencySum: 0, latencyCount: 0 }]]]),
    };
    const [api] = buildComponents(page, rows, now, FEED_PARAMS);
    expect(PublicComponent.safeParse(api).success).toBe(true);
    expect(api?.days.at(-1)).toEqual({ date: '2026-12-06', uptime: 50, state: 'major_outage' });
    expect(api?.days[0]?.date).toBe('2026-09-08');
  });
});
