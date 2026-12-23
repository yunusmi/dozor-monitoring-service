// T-429: the plan of a new handover (owner answers Q-139, Q-142), checked against core: the person on call now stays on, the shift that
// holds now ends at the first new handover, the order goes on, the anchor falls on the new weekday.
import { DAY, effectiveTimeline, HOUR, layerTimeline, sameInBothLayers, type Schedule as CoreSchedule } from '@dozor/core/oncall';
import { describe, expect, it } from 'vitest';
import { planHandoff, type Handoff, type HandoffPlan } from './handoff.ts';
import type { LayerRecord, ScheduleRecord } from './store.ts';

const A = 'user-a';
const B = 'user-b';
const C = 'user-c';
const D = 'user-d';
const at = (iso: string): number => Date.parse(iso);

function layer(kind: LayerRecord['kind'], members: readonly string[], rotationDays = 7, offsetDays = 0): LayerRecord {
  return { id: `layer-${kind}`, kind, rotationDays, members, offsetDays, restrictions: null };
}

function schedule(layers: readonly LayerRecord[], patch: Partial<ScheduleRecord> = {}): ScheduleRecord {
  return { id: 'sch', name: 'B', team: null, timezone: 'UTC', handoffDow: 1, handoffTime: '00:00:00', anchorDate: '2030-01-07', samePersonBothLayers: false, createdAt: new Date(0), layers, ...patch };
}

/** The stored schedule, or the one the plan makes, as core computes it (no overrides, no vacations). */
function coreOf(rec: ScheduleRecord, plan?: { readonly next: Handoff; readonly plan: HandoffPlan }, samePersonBothLayers: 'allow' | 'forbid' = 'allow'): CoreSchedule {
  const turned = new Map(plan?.plan.layers.map((l) => [l.id, l.members]));
  return {
    id: rec.id,
    timezone: rec.timezone,
    handoffDow: plan?.next.dow ?? rec.handoffDow,
    handoffTime: plan?.next.time ?? rec.handoffTime,
    anchorDate: plan?.plan.anchorDate ?? rec.anchorDate,
    rules: { samePersonBothLayers },
    layers: rec.layers.map((l) => ({ kind: l.kind, rotationDays: l.rotationDays, offsetDays: l.offsetDays, members: [...(turned.get(l.id) ?? l.members)] })),
    overrides: [],
    vacations: [],
  };
}

/** Who holds each stretch of a layer from `from` for `days` days: [user, start] pairs. */
function stretches(s: CoreSchedule, kind: LayerRecord['kind'], from: number, days: number): [string | null, string][] {
  return layerTimeline(s, kind, from, from + days * DAY).map((x) => [x.userId, new Date(x.start).toISOString()]);
}

function planned(rec: ScheduleRecord, next: Handoff, now: number): { readonly next: Handoff; readonly plan: HandoffPlan } {
  const plan = planHandoff(rec, next, now);
  if (plan === null) throw new Error('no plan');
  return { next, plan };
}

describe('a weekly rotation (the R1 default): the first new weekday and time after now', () => {
  // A from Mon 7 Jan 00:00, B from Mon 14 Jan, C from Mon 21 Jan (UTC)
  const rec = schedule([layer('primary', [A, B, C])]);

  it('earlier in the week: the shift of B shrinks to Friday 10:00, then C and A follow; the list stays', () => {
    const now = at('2030-01-16T12:00:00Z');
    const p = planned(rec, { dow: 5, time: '10:00' }, now);
    expect(p.plan).toEqual({ anchorDate: '2030-01-04', nextHandover: at('2030-01-18T10:00:00Z'), layers: [{ id: 'layer-primary', kind: 'primary', turn: 0, members: [A, B, C] }] });
    expect(stretches(coreOf(rec, p), 'primary', now, 14)).toEqual([
      [B, '2030-01-16T12:00:00.000Z'],
      [C, '2030-01-18T10:00:00.000Z'],
      [A, '2030-01-25T10:00:00.000Z'],
    ]);
  });

  it('later in the week: the shift of B stretches to Sunday 10:00 of the next week, then C', () => {
    const now = at('2030-01-14T06:00:00Z');
    const p = planned(rec, { dow: 7, time: '10:00' }, now);
    expect(p.plan).toMatchObject({ anchorDate: '2030-01-06', nextHandover: at('2030-01-20T10:00:00Z') });
    expect(stretches(coreOf(rec, p), 'primary', now, 8)).toEqual([
      [B, '2030-01-14T06:00:00.000Z'],
      [C, '2030-01-20T10:00:00.000Z'],
    ]);
  });

  it('the time alone, on the handover day after the handover: the next one is today at the new time', () => {
    const now = at('2030-01-14T02:00:00Z');
    const p = planned(rec, { dow: 1, time: '18:00' }, now);
    expect(p.plan).toMatchObject({ anchorDate: '2030-01-07', nextHandover: at('2030-01-14T18:00:00Z') });
    // B (since 00:00) is on call until 18:00 today, then C, as the rule says (the next handover after now)
    expect(stretches(coreOf(rec, p), 'primary', now, 2)).toEqual([
      [B, '2030-01-14T02:00:00.000Z'],
      [C, '2030-01-14T18:00:00.000Z'],
    ]);
  });

  it('exactly at a handover: the person who starts now is the one who stays on', () => {
    const now = at('2030-01-14T00:00:00Z');
    const p = planned(rec, { dow: 3, time: '00:00' }, now);
    expect(stretches(coreOf(rec, p), 'primary', now, 10)).toEqual([
      [B, '2030-01-14T00:00:00.000Z'],
      [C, '2030-01-16T00:00:00.000Z'],
      [A, '2030-01-23T00:00:00.000Z'],
    ]);
  });

  it('the same handover as stored: the same anchor, no turn, the handover that was due', () => {
    const now = at('2030-01-16T12:00:00Z');
    expect(planHandoff(rec, { dow: 1, time: '00:00' }, now)).toEqual({ anchorDate: '2030-01-07', nextHandover: at('2030-01-21T00:00:00Z'), layers: [{ id: 'layer-primary', kind: 'primary', turn: 0, members: [A, B, C] }] });
  });
});

describe('the lists turn when the anchor alone cannot keep the order', () => {
  it('a daily rotation of 7 people: a new weekday turns the list so that today’s person stays and tomorrow’s follows', () => {
    const people = ['m0', 'm1', 'm2', 'm3', 'm4', 'm5', 'm6'];
    const rec = schedule([layer('primary', people, 1)]);
    const now = at('2030-01-09T12:00:00Z'); // m2 (shift 2 from Mon 7 Jan)
    const p = planned(rec, { dow: 5, time: '00:00' }, now);
    expect(p.plan).toMatchObject({ anchorDate: '2030-01-04', layers: [{ turn: 4, members: ['m4', 'm5', 'm6', 'm0', 'm1', 'm2', 'm3'] }] });
    expect(stretches(coreOf(rec, p), 'primary', now, 3)).toEqual(stretches(coreOf(rec), 'primary', now, 3));
  });

  it('two layers with a lag: each keeps its person now and its order; the reserve’s shift shrinks to its own new handover', () => {
    // primary A, B weekly Mon 10:00; reserve C, D a day behind (Tue 10:00)
    const rec = schedule([layer('primary', [A, B]), layer('secondary', [C, D], 7, 1)], { handoffTime: '10:00:00' });
    const now = at('2030-01-21T09:00:00Z'); // B since Mon 14 Jan 10:00, D since Tue 15 Jan 10:00
    const p = planned(rec, { dow: 7, time: '10:00' }, now);
    expect(p.plan).toMatchObject({
      anchorDate: '2030-01-06',
      nextHandover: at('2030-01-27T10:00:00Z'),
      layers: [{ kind: 'primary', turn: 1, members: [B, A] }, { kind: 'secondary', turn: 0, members: [C, D] }],
    });
    const s = coreOf(rec, p);
    expect(stretches(s, 'primary', now, 8)).toEqual([[B, '2030-01-21T09:00:00.000Z'], [A, '2030-01-27T10:00:00.000Z']]);
    // the reserve's handover is a day after the primary's: Monday 10:00
    expect(stretches(s, 'secondary', now, 8)).toEqual([[D, '2030-01-21T09:00:00.000Z'], [C, '2030-01-21T10:00:00.000Z'], [D, '2030-01-28T10:00:00.000Z']]);
  });

  it('a reserve lag of 3 days: the plan keeps each person now, yet B ends up on both layers, so Q-40 must be checked on the moved schedule', () => {
    // primary A, B, C weekly Fri 10:00 from Fri 4 Jan; reserve C, A, B three days behind (Mon 10:00): nobody is on both layers
    const rec = schedule([layer('primary', [A, B, C]), layer('secondary', [C, A, B], 7, 3)], { handoffDow: 5, handoffTime: '10:00:00', anchorDate: '2030-01-04' });
    const now = at('2030-01-16T12:00:00Z'); // B primary since Fri 11 Jan, A reserve since Mon 14 Jan
    const p = planned(rec, { dow: 2, time: '10:00' }, now);
    expect(p.plan).toMatchObject({
      anchorDate: '2030-01-01',
      nextHandover: at('2030-01-22T10:00:00Z'),
      layers: [{ kind: 'primary', turn: 2, members: [C, A, B] }, { kind: 'secondary', turn: 0, members: [C, A, B] }],
    });
    const window = [now, now + 120 * DAY] as const;
    expect(sameInBothLayers(coreOf(rec, undefined, 'forbid'), ...window)).toEqual([]);
    const after = coreOf(rec, p, 'forbid');
    // the reserve now hands over on Fridays: B from Fri 18 Jan, while B stays primary until Tue 22 Jan
    expect(sameInBothLayers(after, ...window)[0]).toEqual({ userId: B, start: at('2030-01-18T10:00:00Z'), end: at('2030-01-22T10:00:00Z') });
    expect(effectiveTimeline(after, 'secondary', at('2030-01-18T10:00:00Z'), at('2030-01-22T10:00:00Z')).map((x) => x.userId)).toEqual([null]);
  });
});

describe('a rotation longer than a week: of the anchors on the new weekday, the first new handover nearest the one that was due', () => {
  it('two weeks, the time moved by 6 hours 2 hours into a shift: the shift ends a week later at the new time, not in 4 hours', () => {
    const rec = schedule([layer('primary', [A, B], 14)]);
    const now = at('2030-01-21T02:00:00Z'); // B since Mon 21 Jan 00:00, due Mon 4 Feb 00:00
    const p = planned(rec, { dow: 1, time: '06:00' }, now);
    expect(p.plan.nextHandover).toBe(at('2030-01-28T06:00:00Z'));
    expect(stretches(coreOf(rec, p), 'primary', now, 22)).toEqual([[B, '2030-01-21T02:00:00.000Z'], [A, '2030-01-28T06:00:00.000Z'], [B, '2030-02-11T06:00:00.000Z']]);
  });
});

describe('the wall clock of the zone', () => {
  it('Europe/Berlin across the start of summer time: Friday 18:00 local before and after', () => {
    const rec = schedule([layer('primary', [A, B, C])], { timezone: 'Europe/Berlin', handoffTime: '10:00:00', anchorDate: '2030-03-04' });
    const now = at('2030-03-27T12:00:00Z');
    const p = planned(rec, { dow: 5, time: '18:00' }, now);
    expect(p.plan.nextHandover).toBe(at('2030-03-29T17:00:00Z'));
    const [, second, third] = layerTimeline(coreOf(rec, p), 'primary', now, now + 14 * DAY);
    expect([second?.start, third?.start]).toEqual([at('2030-03-29T17:00:00Z'), at('2030-04-05T16:00:00Z')]);
  });
});

describe('invariants over many settings', () => {
  it('now: the same person in every layer; the next handover within one shift; then the next person of the stored order', () => {
    const lists = [[A], [A, B], [A, B, C], [A, B, C, D], ['p0', 'p1', 'p2', 'p3', 'p4', 'p5', 'p6']];
    let checked = 0;
    for (const rotationDays of [1, 2, 3, 7, 14, 30]) {
      for (const members of lists) {
        for (const dow of [1, 3, 5, 7]) {
          for (const time of ['00:00', '09:30', '23:59']) {
            for (const now of [at('2030-01-09T12:00:00Z'), at('2030-02-11T00:00:00Z'), at('2030-05-30T23:59:00Z')]) {
              const reserve = [...members].reverse();
              const rec = schedule([layer('primary', members, rotationDays), layer('secondary', reserve, rotationDays, 1)], { handoffTime: '10:00:00' });
              const p = planned(rec, { dow, time }, now);
              const label = JSON.stringify({ rotationDays, n: members.length, dow, time, now: new Date(now).toISOString() });
              const before = coreOf(rec);
              const after = coreOf(rec, p);
              expect(new Date(`${p.plan.anchorDate}T00:00:00Z`).getUTCDay() || 7, label).toBe(dow);
              expect(p.plan.nextHandover > now && p.plan.nextHandover <= now + rotationDays * DAY + HOUR, label).toBe(true);
              for (const kind of ['primary', 'secondary'] as const) {
                const was = layerTimeline(before, kind, now, now + 1)[0]?.userId;
                expect(layerTimeline(after, kind, now, now + 1)[0]?.userId, `${label} ${kind}`).toBe(was);
              }
              const [current, following] = layerTimeline(after, 'primary', now, now + (rotationDays + 2) * DAY);
              if (members.length > 1) {
                const position = members.indexOf(current?.userId ?? '');
                expect([current?.end, following?.start, following?.userId], label).toEqual([p.plan.nextHandover, p.plan.nextHandover, members[(position + 1) % members.length]]);
              }
              checked++;
            }
          }
        }
      }
    }
    expect(checked).toBe(6 * 5 * 4 * 3 * 3);
  });
});

describe('what cannot be planned', () => {
  const now = at('2030-01-16T12:00:00Z');

  it('a stored anchor on another weekday, a zone core does not know, no layer, a malformed date: null', () => {
    expect(planHandoff(schedule([layer('primary', [A])], { anchorDate: '2030-01-08' }), { dow: 5, time: '10:00' }, now)).toBeNull();
    expect(planHandoff(schedule([layer('primary', [A])], { timezone: 'Mars/Olympus' }), { dow: 5, time: '10:00' }, now)).toBeNull();
    expect(planHandoff(schedule([]), { dow: 5, time: '10:00' }, now)).toBeNull();
    expect(planHandoff(schedule([layer('primary', [A])], { anchorDate: '2030-02-30' }), { dow: 5, time: '10:00' }, now)).toBeNull();
    expect(planHandoff(schedule([layer('primary', [A])], { anchorDate: '7 Jan 2030' }), { dow: 5, time: '10:00' }, now)).toBeNull();
  });

  it('a layer core cannot compute (no members, a length of 0), a time core refuses, an instant it does not compute: null', () => {
    expect(planHandoff(schedule([layer('primary', [])]), { dow: 5, time: '10:00' }, now)).toBeNull();
    expect(planHandoff(schedule([layer('primary', [A], 0)]), { dow: 5, time: '10:00' }, now)).toBeNull();
    expect(planHandoff(schedule([layer('primary', [A])]), { dow: 5, time: '25:00' }, now)).toBeNull();
    expect(planHandoff(schedule([layer('primary', [A])]), { dow: 8, time: '10:00' }, now)).toBeNull();
    expect(planHandoff(schedule([layer('primary', [A])]), { dow: 5, time: '10:00' }, Number.NaN)).toBeNull();
    expect(planHandoff(schedule([layer('primary', [A])]), { dow: 5, time: '10:00' }, Date.UTC(9999, 11, 30))).toBeNull();
  });
});
