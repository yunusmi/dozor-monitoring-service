// nextFire and previousFire against an independent oracle: a minute-by-minute scan of the wall clock around transitions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nextFire, parseCron, previousFire } from './index.ts';
import type { CronSchedule, DstPolicy } from './index.ts';

const MIN = 60_000;
const DAY = 86_400_000;
const HOUR = 60 * MIN;

const POLICIES: readonly DstPolicy[] = (['first', 'both'] as const).flatMap((overlap) =>
  (['shift', 'gap_end', 'skip'] as const).map((gap) => ({ overlap, gap })),
);

// Zone and the UTC day in the middle of the window.
const WINDOWS: readonly (readonly [string, string])[] = [
  ['America/New_York', '2026-03-08'],
  ['America/New_York', '2026-11-01'],
  ['Europe/Berlin', '2026-03-29'],
  ['Europe/Berlin', '2026-10-25'],
  ['Australia/Lord_Howe', '2026-04-04'], // half an hour
  ['Australia/Lord_Howe', '2026-10-03'],
  ['America/Nuuk', '2026-03-29'], // the gap ends at midnight
  ['America/Nuuk', '2026-10-25'],
  ['America/St_Johns', '2010-11-07'], // 00:01 goes back to 23:01 of the day before
  ['America/St_Johns', '2010-03-14'],
  ['Asia/Pyongyang', '2018-05-04'], // 23:30 jumps to 00:00
  ['Asia/Pyongyang', '2015-08-14'],
  ['Pacific/Apia', '2011-12-30'], // a whole day is missing
  ['America/Havana', '2026-03-08'], // midnight does not exist
  ['America/Havana', '2026-11-01'],
  ['Antarctica/Troll', '2026-03-29'], // two hours
  ['Africa/Casablanca', '2026-03-22'], // negative DST
  ['Asia/Kolkata', '2026-12-01'],
];

const SCHEDULES = ['* * * * *', '30 2 * * *', '0,45 0,23 * * *', '0 0 * * *', '1,59 0-3,22-23 */2 * *', '20 1 * * sun', '10 23 28-31 * *'];

interface Local {
  readonly t: number;
  readonly wall: number;
}

function wallClock(timeZone: string, from: number, to: number): Local[] {
  const f = new Intl.DateTimeFormat('en-GB', { timeZone, hourCycle: 'h23', dateStyle: 'short', timeStyle: 'short' });
  const out: Local[] = [];
  for (let t = from; t <= to; t += MIN) {
    const m = /^(\d+)\/(\d+)\/(\d+), (\d+):(\d+)$/.exec(f.format(t));
    assert.ok(m, f.format(t));
    const [d = 0, mo = 0, y = 0, h = 0, mi = 0] = m.slice(1).map(Number);
    out.push({ t, wall: Date.UTC(y, mo - 1, d, h, mi) });
  }
  return out;
}

function matches(s: CronSchedule, wall: number): boolean {
  const d = new Date(wall);
  if (!s.months.has(d.getUTCMonth() + 1) || !s.hours.includes(d.getUTCHours()) || !s.minutes.includes(d.getUTCMinutes())) return false;
  const dom = s.daysOfMonth.has(d.getUTCDate());
  const dow = s.daysOfWeek.has(d.getUTCDay());
  return s.domRestricted && s.dowRestricted ? dom || dow : dom && dow;
}

function oracle(s: CronSchedule, clock: readonly Local[], dst: DstPolicy): number[] {
  const fires = new Set<number>();
  const shown = new Set<number>();
  let previous: Local | null = null;
  for (const now of clock) {
    if (previous !== null) {
      for (let w = previous.wall + MIN; w < now.wall; w += MIN) {
        if (!matches(s, w) || dst.gap === 'skip') continue;
        fires.add(dst.gap === 'gap_end' ? now.t : previous.t + (w - previous.wall));
      }
    }
    if (matches(s, now.wall) && (dst.overlap === 'both' || !shown.has(now.wall))) fires.add(now.t);
    shown.add(now.wall);
    previous = now;
  }
  return [...fires].sort((a, b) => a - b);
}

for (const [zone, date] of WINDOWS) {
  test(`oracle: ${zone} around ${date}`, () => {
    const mid = Date.parse(`${date}T12:00:00Z`);
    const clock = wallClock(zone, mid - 3 * DAY, mid + 3 * DAY);
    // queries stay two days inside the scanned range, so that every fire that they can meet is known
    const from = mid - 30 * HOUR;
    const to = mid + 30 * HOUR;
    const changes = clock.filter((c, i) => i > 0 && c.wall - (clock[i - 1]?.wall ?? 0) !== MIN).map((c) => c.t);
    assert.equal(changes.length, zone === 'Asia/Kolkata' ? 0 : 1, 'one transition in the window');
    let compared = 0;
    for (const expr of SCHEDULES) {
      const p = parseCron(expr);
      assert.ok(p.ok, expr);
      for (const dst of POLICIES) {
        const fires = oracle(p.schedule, clock, dst);
        const queries = new Set<number>();
        for (const c of changes) for (const d of [-1440, -60, -1, 0, 29, 60]) queries.add(c + d * MIN);
        for (const c of changes) queries.add(c - 1).add(c + 30_000);
        for (let t = from; t <= to; t += 17 * HOUR + 13 * MIN) queries.add(t);
        for (const q of queries) {
          const label = `${expr} ${dst.overlap} ${dst.gap} at ${new Date(q).toISOString()}`;
          const next = fires.find((t) => t > q) ?? null;
          const previous = fires.findLast((t) => t <= q) ?? null;
          // beyond the scanned range the oracle knows nothing
          if (next !== null && next < (clock.at(-1)?.t ?? 0) - DAY) {
            assert.equal(nextFire(p.schedule, zone, q, dst), next, `next ${label}`);
            compared++;
          }
          if (previous !== null && previous > (clock[0]?.t ?? 0) + DAY) {
            assert.equal(previousFire(p.schedule, zone, q, dst), previous, `previous ${label}`);
            compared++;
          }
        }
      }
    }
    assert.ok(compared > 250, `${compared} comparisons`);
  });
}

test('oracle: the fires around a transition form one gapless, strictly ascending chain in both directions', () => {
  for (const [zone, date] of WINDOWS.slice(0, 8)) {
    const mid = Date.parse(`${date}T12:00:00Z`);
    const clock = wallClock(zone, mid - 2 * DAY, mid + 2 * DAY);
    const p = parseCron('30 */2 * * *');
    assert.ok(p.ok);
    const dst: DstPolicy = { overlap: 'both', gap: 'shift' };
    const expected = oracle(p.schedule, clock, dst).filter((t) => t > mid - DAY && t <= mid + DAY);
    const forward: number[] = [];
    for (let t = nextFire(p.schedule, zone, mid - DAY, dst); t !== null && t <= mid + DAY; t = nextFire(p.schedule, zone, t, dst)) forward.push(t);
    assert.deepEqual(forward, expected, `${zone} forward`);
    const back: number[] = [];
    for (let t = previousFire(p.schedule, zone, mid + DAY, dst); t !== null && t > mid - DAY; t = previousFire(p.schedule, zone, t - 1, dst)) back.push(t);
    assert.deepEqual(back.reverse(), expected, `${zone} backward`);
  }
});
