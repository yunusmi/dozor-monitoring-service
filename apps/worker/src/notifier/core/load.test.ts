// T-335: the notifier reads the schedules of a company as the escalation does (escalation/schedules.ts toCoreSchedule): a layer member
// who left the company is on vacation and the next member covers (Q-40), so the notifier, the escalation, the timeline and GET /me/shift
// share one definition of who is on call. The stricter readings of toCoreSchedule apply here too.
import { DAY, effectiveTimeline, onCallAt, type Schedule } from '@dozor/core/oncall';
import { describe, expect, it } from 'vitest';
import { toCoreSchedule } from '../../escalation/schedules.ts';
import { type Answer, fakeQuery } from './fakes.test-support.ts';
import { onShiftNow } from './fanout.ts';
import { LAST_FAILURE_COLUMNS, LAST_FAILURE_JOINS, LAST_FAILURE_LOOKBACK_S, lastFailureOf, loadIncident, loadSchedules, membersAmong } from './load.ts';

const ORG = '0190a1b2-c3d4-7e5f-8a9b-000000000001';
const SCHEDULE = '0190a1b2-c3d4-7e5f-8a9b-0000000000d1';
const OTHER = '0190a1b2-c3d4-7e5f-8a9b-0000000000d2';
const GONE = '0190a1b2-c3d4-7e5f-8a9b-0000000000b1';
const COVER = '0190a1b2-c3d4-7e5f-8a9b-0000000000b2';
const THIRD = '0190a1b2-c3d4-7e5f-8a9b-0000000000b3';
const RESERVE = '0190a1b2-c3d4-7e5f-8a9b-0000000000b4';
// Monday 2026-01-05 09:00 UTC is the first handoff: GONE has the first week, COVER the second, THIRD the third.
const AT = Date.UTC(2026, 0, 5, 12);

type Row = Readonly<Record<string, unknown>>;

const head = (over: Row = {}): Row => ({
  id: SCHEDULE,
  timezone: 'UTC',
  handoff_dow: 1,
  handoff_time: '09:00:00',
  anchor_date: '2026-01-05',
  same_person_both_layers: false,
  ...over,
});
const layer = (over: Row = {}): Row => ({ schedule_id: SCHEDULE, kind: 'primary', rotation_days: 7, members: [GONE, COVER, THIRD], offset_days: 0, restrictions: null, ...over });

interface Stored {
  readonly heads?: readonly Row[];
  readonly layers?: readonly Row[];
  readonly overrides?: readonly Row[];
  readonly members?: readonly string[];
}

function stored(s: Stored): Answer {
  const asked = (list: unknown): readonly unknown[] => (Array.isArray(list) ? list : []);
  return (sql, values) => {
    if (sql.includes('FROM schedules')) return [...(s.heads ?? [head()])];
    if (sql.includes('FROM schedule_layers')) return [...(s.layers ?? [layer()])];
    if (sql.includes('FROM oncall_vacations')) return [];
    if (sql.includes('FROM schedule_overrides')) return [...(s.overrides ?? [])];
    if (sql.includes('FROM memberships')) return (s.members ?? [COVER, THIRD, RESERVE]).filter((id) => asked(values[1]).includes(id)).map((user_id) => ({ user_id }));
    return undefined;
  };
}

async function load(s: Stored, at = AT) {
  const { query, statements } = fakeQuery(() => at, stored(s));
  return { ...(await loadSchedules(query, ORG, at)), statements };
}

/** Who core's effectiveTimeline (the engine of the timeline and of GET /me/shift) puts on call at `at` in some layer. */
function onCallByTimeline(schedules: Readonly<Record<string, Schedule>>, at: number): Set<string> {
  const out = new Set<string>();
  for (const s of Object.values(schedules)) {
    for (const kind of ['primary', 'secondary'] as const) {
      if (!s.layers.some((l) => l.kind === kind)) continue;
      for (const seg of effectiveTimeline(s, kind, at, at + 1)) if (seg.userId !== null) out.add(seg.userId);
    }
  }
  return out;
}

describe('loadSchedules (T-335)', () => {
  it('control: every layer member is a member, the rotation puts GONE on call', async () => {
    const { schedules, problems } = await load({ members: [GONE, COVER, THIRD] });
    expect(problems).toEqual([]);
    expect(schedules[SCHEDULE]?.vacations).toEqual([]);
    expect(onShiftNow(schedules, AT)).toEqual(new Set([GONE]));
  });

  it('a member who left is on vacation over [at - 1 day, at + 1 day]: the next member covers and is on shift, the one who left is not', async () => {
    const { schedules, problems } = await load({});
    expect(problems).toEqual([]);
    expect(schedules[SCHEDULE]?.vacations).toEqual([{ userId: GONE, startsAt: AT - DAY, endsAt: AT + DAY }]);
    expect(onCallAt(schedules[SCHEDULE]!, AT)).toMatchObject({ userId: COVER });
    expect(onShiftNow(schedules, AT)).toEqual(new Set([COVER]));
    // a cover does not shift the rotation: the next week is still COVER's own, the one after THIRD's
    const later = await load({}, AT + 7 * DAY);
    expect(onShiftNow(later.schedules, AT + 7 * DAY)).toEqual(new Set([COVER]));
    const third = await load({}, AT + 14 * DAY);
    expect(onShiftNow(third.schedules, AT + 14 * DAY)).toEqual(new Set([THIRD]));
  });

  it('one definition: the schedule is exactly what the escalation builds from the same rows, and on shift is what the timeline says', async () => {
    const reserve = layer({ kind: 'secondary', members: [RESERVE, GONE] });
    const override = { schedule_id: SCHEDULE, id: 'o1', kind: 'manual', user_id: THIRD, starts_at: new Date(AT - 3_600_000), ends_at: new Date(AT + 3_600_000), created_by: null, created_at: new Date(AT - DAY) };
    const rows = { heads: [head()], layers: [layer(), reserve], overrides: [override] };
    const { schedules } = await load(rows);
    const escalation = toCoreSchedule({ schedule: head(), layers: [layer(), reserve], overrides: [override] }, new Set([COVER, THIRD, RESERVE]), AT);
    expect(schedules[SCHEDULE]).toEqual(escalation.schedule);
    expect(onShiftNow(schedules, AT)).toEqual(onCallByTimeline(schedules, AT));
    // the override of THIRD covers the primary now; the reserve is RESERVE
    expect(onShiftNow(schedules, AT)).toEqual(new Set([THIRD, RESERVE]));
  });

  it('every member of a layer gone: nobody is on call there (core says all_on_vacation, the admins are paged by the fan-out)', async () => {
    const { schedules } = await load({ members: [] });
    expect(onCallAt(schedules[SCHEDULE]!, AT)).toMatchObject({ userId: null, nobody: 'all_on_vacation' });
    expect(onShiftNow(schedules, AT)).toEqual(new Set());
  });

  it('reads membership once for the members listed in every layer, with the statement of the escalation; ids that are no uuid are never sent', async () => {
    const odd = layer({ schedule_id: OTHER, members: ['not-a-uuid', THIRD, 7] });
    const { schedules, statements } = await load({ heads: [head(), head({ id: OTHER })], layers: [layer(), odd] });
    const reads = statements.filter((s) => s.sql.includes('FROM memberships'));
    expect(reads).toHaveLength(1);
    expect(reads[0]?.sql).toBe('SELECT user_id FROM memberships WHERE org_id = $1 AND user_id = ANY ($2::uuid[])');
    expect(reads[0]?.values).toEqual([ORG, [GONE, COVER, THIRD]]);
    // an id that can never be a member is on vacation like one who left: core skips it, THIRD is on call in the other schedule
    expect(schedules[OTHER]?.vacations).toEqual([{ userId: 'not-a-uuid', startsAt: AT - DAY, endsAt: AT + DAY }]);
    expect(onCallAt(schedules[OTHER]!, AT)).toMatchObject({ userId: THIRD });
  });

  it('no schedule: nothing else is read; no listed member: no membership read', async () => {
    const none = await load({ heads: [] });
    expect(none).toMatchObject({ schedules: {}, problems: [] });
    expect(none.statements).toHaveLength(1);
    const empty = await load({ layers: [layer({ members: [] })] });
    expect(empty.statements.some((s) => s.sql.includes('FROM memberships'))).toBe(false);
    const { query, statements } = fakeQuery(() => AT);
    expect(await membersAmong(query, ORG, ['not-a-uuid'])).toEqual(new Set());
    expect(statements).toEqual([]);
  });

  it('the overrides read are those that cover the instant, on the clock given', async () => {
    const { statements } = await load({});
    const read = statements.find((s) => s.sql.includes('FROM schedule_overrides'));
    expect(read?.sql).toMatch(/starts_at <= \$2 AND ends_at > \$2/);
    expect(read?.values).toEqual([ORG, new Date(AT)]);
  });
});

describe('loadSchedules: the stricter readings of the escalation (T-335)', () => {
  it('a layer of an unknown kind is left out (no guess of primary) and reported', async () => {
    const { schedules, problems } = await load({ layers: [layer({ kind: 'tertiary' })], members: [GONE, COVER, THIRD] });
    expect(schedules[SCHEDULE]?.layers).toEqual([]);
    expect(problems).toEqual(['notifier.schedule_problems']);
    expect(onShiftNow(schedules, AT)).toEqual(new Set());
  });

  it('same_person_both_layers that is not a boolean: the schedule is not used (reported), never read as forbid', async () => {
    for (const value of [null, 'true', 1]) {
      const { schedules, problems } = await load({ heads: [head({ same_person_both_layers: value }), head({ id: OTHER })], layers: [layer(), layer({ schedule_id: OTHER })] });
      expect(Object.keys(schedules)).toEqual([OTHER]);
      expect(problems).toEqual(expect.arrayContaining(['notifier.schedule_unreadable', 'notifier.schedule_problems']));
    }
  });

  it('an override of an unknown kind is left out (not read as manual), a malformed restriction is reported, both page rather than mute', async () => {
    const override = { schedule_id: SCHEDULE, id: 'o1', kind: 'gift', user_id: THIRD, starts_at: new Date(AT - 1000), ends_at: new Date(AT + 1000), created_by: null, created_at: new Date(AT - DAY) };
    const { schedules, problems } = await load({ layers: [layer({ restrictions: 'nights' })], overrides: [override] });
    expect(schedules[SCHEDULE]?.overrides).toEqual([]);
    expect(schedules[SCHEDULE]?.layers[0]?.restrictions).toBeUndefined();
    expect(problems).toEqual(['notifier.schedule_problems']);
    expect(onShiftNow(schedules, AT)).toEqual(new Set([COVER]));
  });

  it('problems are codes only: no id, no member', async () => {
    const { problems } = await load({ heads: [head({ same_person_both_layers: null })] });
    expect(JSON.stringify(problems)).not.toMatch(/0190a1b2/);
  });
});

// T-431: the last failure of the incident's check ({{check.error}}) is read with the incident, in the same statement.
describe('loadIncident: the last failure of the check (T-431)', () => {
  const INCIDENT = '0190a1b2-c3d4-7e5f-8a9b-0000000000e1';
  const incident = (over: Row = {}): Row => ({
    id: INCIDENT,
    number: 4,
    title: 'API down',
    status: 'triggered',
    severity: 'critical',
    env_id: 'env',
    env_name: 'Production',
    service_name: 'gateway',
    started_at: new Date(AT),
    escalation_policy_snapshot: {},
    escalation_plan_base: 0,
    escalation_level: 0,
    ...over,
  });
  const read = async (row: Row | null) => {
    const { query, statements } = fakeQuery(() => AT, (sql) => (sql.includes('FROM incidents i') ? (row === null ? [] : [row]) : undefined));
    return { incident: await loadIncident(query, ORG, INCIDENT), statements };
  };
  /** The statement without line breaks and repeated spaces. */
  const flat = (sql: string): string => sql.replace(/\s+/g, ' ');

  it('one statement: the incident with the error and the kind of its check; no read per incident or per result', async () => {
    const { incident: row, statements } = await read(incident({ check_error: 'auth_failed', check_kind: 'k8s' }));
    expect(row).toMatchObject({ id: INCIDENT, title: 'API down', checkError: 'auth_failed', checkKind: 'k8s' });
    expect(statements).toHaveLength(1);
    expect(statements[0]?.values).toEqual([ORG, INCIDENT]);
    expect(statements[0]?.sql).toContain(LAST_FAILURE_COLUMNS);
    expect(statements[0]?.sql).toContain(LAST_FAILURE_JOINS);
    expect(flat(statements[0]?.sql ?? '')).toMatch(/WHERE i\.org_id = \$1 AND i\.id = \$2$/);
  });

  it('the latest failure: outcome fail only, of the root check in the incident env, the newest in [greatest(started_at, end) - lookback, end]', () => {
    const sql = flat(LAST_FAILURE_JOINS);
    expect(sql).toContain('LEFT JOIN LATERAL ( SELECT r.error FROM check_results_of_org r');
    expect(sql).toContain("r.org_id = i.org_id AND r.check_id = i.root_check_id AND r.env_id = i.env_id AND r.outcome = 'fail'");
    // at most one lookback before the end (resolved_at or now), never before started_at - lookback; the bounds are plain values in the
    // view (a subquery that is not folded back), so they reach the index condition
    expect(sql).toContain(
      `CROSS JOIN LATERAL ( SELECT greatest(i.started_at, coalesce(i.resolved_at, now())) - make_interval(secs => ${String(LAST_FAILURE_LOOKBACK_S)}) AS from_at, coalesce(i.resolved_at, now()) AS to_at OFFSET 0 ) lw`,
    );
    expect(sql).toContain('AND r.time >= lw.from_at AND r.time <= lw.to_at ORDER BY');
    // one sort key: the ordered index scan stops at the first row (no sort over the window)
    expect(sql).toContain('ORDER BY r.time DESC LIMIT 1 ) lf ON true');
    // the kind of the check, of the same company; a deleted check leaves the error and no kind
    expect(sql).toContain('LEFT JOIN checks ck ON ck.org_id = i.org_id AND ck.id = i.root_check_id');
    expect(sql).not.toMatch(/no_data|\$\d/);
    expect(LAST_FAILURE_LOOKBACK_S).toBe(86_400);
  });

  it('no failing result, no check or a value that is not text: null, never a guess', async () => {
    expect((await read(incident())).incident).toMatchObject({ checkError: null, checkKind: null });
    expect((await read(incident({ check_error: null, check_kind: null }))).incident).toMatchObject({ checkError: null, checkKind: null });
    for (const value of [5, {}, ['auth_failed'], true, new Date(AT)]) {
      expect(lastFailureOf({ check_error: value, check_kind: value })).toEqual({ checkError: null, checkKind: null });
    }
    // the stored text is passed on as it is: personErrorText and the renderer read it, not the loader
    expect(lastFailureOf({ check_error: '', check_kind: 'http' })).toEqual({ checkError: '', checkKind: 'http' });
    expect(lastFailureOf({ check_error: 'HTTP 503' })).toEqual({ checkError: 'HTTP 503', checkKind: null });
    expect((await read(null)).incident).toBeNull();
  });
});
