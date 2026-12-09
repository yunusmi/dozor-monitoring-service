// SLO burn alerts against a fake database (T-328): stored SLOs that cannot be read, the rules of the spec at their edges, once per bucket,
// the minimum sample, the warnings of the digest, and the statement of the counts.
import type { Row } from '@dozor/database/client';
import { describe, expect, it } from 'vitest';
import { fakeQuery, memoryLogger } from '../../notifier/core/fakes.test-support.ts';
import { SEND_ONCE_SQL } from '../../notifier/digest/once.ts';
import { INTERIM_BURN_POLICY } from '../../notifier/digest/params.ts';
import { readScheduledMessage } from '../../notifier/digest/payload.ts';
import { bucketOf, burnCompany, countedUntil, SloBurnJob, sloWarnings } from './burn.ts';
import { burnCounts, readSloRow } from './store.ts';

const ORG = '01890000-0000-7000-8000-000000000001';
const SLO = '01890000-0000-7000-8000-000000000002';
const SLO2 = '01890000-0000-7000-8000-000000000003';
const CHECK = '01890000-0000-7000-8000-000000000004';
const HOUR = 3_600_000;
const NOW = Date.parse('2026-12-09T10:17:42.500Z');
const TO = Date.parse('2026-12-09T10:17:00Z');

const slo = (over: Record<string, unknown> = {}): Row => ({
  id: SLO,
  name: 'API availability',
  sli: { kind: 'availability', check_ids: [CHECK] },
  target: '99.500',
  ...over,
});

/** Counts by window length: [good, total]. */
type Windows = Readonly<Record<number, readonly [number, number]>>;

function db(slos: readonly Row[], windows: Windows, inserted = true) {
  return fakeQuery(
    () => NOW,
    (sql, values) => {
      if (sql.includes('FROM slos')) return [...slos];
      if (sql.includes('good_0')) {
        // $4.. are the starts of the windows in order
        const row: Record<string, string> = {};
        values.slice(3).forEach((start, k) => {
          if (!(start instanceof Date)) return;
          const [good, total] = windows[TO - start.getTime()] ?? [0, 0];
          row[`good_${String(k)}`] = String(good);
          row[`total_${String(k)}`] = String(total);
        });
        return [row];
      }
      if (sql.includes('FOR KEY SHARE')) return [{ id: ORG }];
      if (sql === SEND_ONCE_SQL) return inserted ? [{ id: '5' }] : [];
      return undefined;
    },
  );
}

describe('readSloRow', () => {
  it('reads a stored SLO and refuses what it cannot read, by part', () => {
    expect(readSloRow(slo())).toEqual({ ok: true, slo: { id: SLO, name: 'API availability', targetMilli: 99_500, sli: { kind: 'availability', checkIds: [CHECK], thresholdMs: null } } });
    expect(readSloRow(slo({ sli: { kind: 'latency', check_ids: [CHECK, CHECK.toUpperCase()], threshold_ms: 300 } }))).toMatchObject({
      ok: true,
      slo: { sli: { kind: 'latency', checkIds: [CHECK], thresholdMs: 300 } },
    });
    const cases: [Record<string, unknown>, string][] = [
      [{ id: 'x' }, 'id'],
      [{ name: '' }, 'name'],
      [{ sli: { kind: 'latency', check_ids: [CHECK] } }, 'sli'],
      [{ sli: { kind: 'error_rate', check_ids: [CHECK] } }, 'sli'],
      [{ sli: { kind: 'availability', check_ids: [] } }, 'sli'],
      [{ sli: null }, 'sli'],
      [{ target: '100.000' }, 'target'],
      [{ target: 'abc' }, 'target'],
      [{ target: 99.5 }, 'target'],
    ];
    for (const [over, problem] of cases) expect(readSloRow(slo(over))).toMatchObject({ ok: false, problem });
  });
});

describe('buckets', () => {
  it('the counted windows end at the last whole minute; a bucket is the rule window on the epoch grid', () => {
    expect(countedUntil(NOW)).toBe(TO);
    expect(bucketOf(TO, HOUR)).toBe(Date.parse('2026-12-09T10:00:00Z'));
    expect(bucketOf(TO, 6 * HOUR)).toBe(Date.parse('2026-12-09T06:00:00Z'));
    expect(bucketOf(Date.parse('2026-12-09T11:00:00Z'), HOUR)).toBe(Date.parse('2026-12-09T11:00:00Z'));
  });
});

describe('burnCompany', () => {
  it('x14 over 1 h fires (critical), x6 over 6 h does not: one message with the numbers', async () => {
    // 99.5%: allowed failed share 0.5%. 1 h: 30 of 400 = 7.5% = x15; 6 h: 30 of 2400 = x2.5.
    const { query, statements } = db([slo()], { [HOUR]: [370, 400], [6 * HOUR]: [2370, 2400] });
    expect(await burnCompany(query, ORG, INTERIM_BURN_POLICY, NOW, memoryLogger())).toEqual({ slos: 1, unreadable: 0, firing: 1, sent: 1 });
    const send = statements.find((s) => s.sql === SEND_ONCE_SQL);
    expect(send?.values.slice(0, 3)).toEqual([ORG, 'slo_burn', `${SLO}:x14-1h:${String(Date.parse('2026-12-09T10:00:00Z'))}`]);
    const message = readScheduledMessage('notify', JSON.parse(String(send?.values[3])));
    expect(message).toEqual({
      kind: 'slo_burn',
      payload: {
        v: 1,
        source: 'slo_burn',
        audience: 'critical_route',
        sloId: SLO,
        ruleId: 'x14-1h',
        severity: 'critical',
        windowMs: HOUR,
        factor: 14,
        rate: 15,
        bad: 30,
        total: 400,
        bucketStart: Date.parse('2026-12-09T10:00:00Z'),
        at: TO,
      },
    });
  });

  it('exactly x14 fires, just below does not; both rules may fire, each its own message', async () => {
    // 1 h: 28 of 400 = 7% = x14 exactly, 27 below; 6 h: 72 of 2400 = 3% = x6 exactly, 71 below.
    const exact = db([slo()], { [HOUR]: [372, 400], [6 * HOUR]: [2328, 2400] });
    expect(await burnCompany(exact.query, ORG, INTERIM_BURN_POLICY, NOW, memoryLogger())).toMatchObject({ firing: 2, sent: 2 });
    expect(exact.statements.filter((s) => s.sql === SEND_ONCE_SQL).map((s) => String(s.values[2]).split(':')[1])).toEqual(['x14-1h', 'x6-6h']);
    const below = db([slo()], { [HOUR]: [373, 400], [6 * HOUR]: [2329, 2400] });
    expect(await burnCompany(below.query, ORG, INTERIM_BURN_POLICY, NOW, memoryLogger())).toMatchObject({ firing: 0, sent: 0 });
  });

  it('fewer events than the minimum sample never fire; no events is no data, never a rate', async () => {
    const few = db([slo()], { [HOUR]: [0, 9], [6 * HOUR]: [0, 9] });
    expect(await burnCompany(few.query, ORG, INTERIM_BURN_POLICY, NOW, memoryLogger())).toMatchObject({ firing: 0 });
    const none = db([slo()], {});
    expect(await burnCompany(none.query, ORG, INTERIM_BURN_POLICY, NOW, memoryLogger())).toMatchObject({ firing: 0 });
    const strict = db([slo()], { [HOUR]: [0, 9] });
    expect(await burnCompany(strict.query, ORG, { ...INTERIM_BURN_POLICY, minEvents: 9 }, NOW, memoryLogger())).toMatchObject({ firing: 1 });
  });

  it('sent before in this bucket: counted as firing, not sent; the audience of the policy is written', async () => {
    const { query } = db([slo()], { [HOUR]: [0, 400] }, false);
    expect(await burnCompany(query, ORG, INTERIM_BURN_POLICY, NOW, memoryLogger())).toMatchObject({ firing: 1, sent: 0 });
    const admins = db([slo()], { [HOUR]: [0, 400] });
    await burnCompany(admins.query, ORG, { audience: 'admins', minEvents: 10 }, NOW, memoryLogger());
    const send = admins.statements.find((s) => s.sql === SEND_ONCE_SQL);
    expect(JSON.parse(String(send?.values[3]))).toMatchObject({ audience: 'admins' });
  });

  it('an SLO that cannot be read is reported and skipped; the others go on', async () => {
    const logger = memoryLogger();
    const { query } = db([slo({ target: '100.000' }), slo({ id: SLO2 })], { [HOUR]: [0, 400] });
    expect(await burnCompany(query, ORG, INTERIM_BURN_POLICY, NOW, logger)).toMatchObject({ slos: 1, unreadable: 1, sent: 1 });
    expect(logger.lines).toEqual([{ level: 'warn', event: 'slo_burn.slo_unreadable', fields: { orgId: ORG, sloId: SLO, problem: 'target' } }]);
  });

  it('a target where x14 can never fire (below about 92.86%) is evaluated, never refused', async () => {
    const { query } = db([slo({ target: '90.000' })], { [HOUR]: [0, 400], [6 * HOUR]: [0, 400] });
    // a total outage burns x10: x14 unreachable, x6 fires
    expect(await burnCompany(query, ORG, INTERIM_BURN_POLICY, NOW, memoryLogger())).toMatchObject({ firing: 1, sent: 1 });
  });
});

describe('sloWarnings (for the digest)', () => {
  it('x1 over 3 days fires at exactly x1, is listed up to the limit and the rest counted', async () => {
    // 2 of 400 = 0.5% = x1
    const { query } = db([slo(), slo({ id: SLO2, name: 'Other' })], { [72 * HOUR]: [398, 400] });
    expect(await sloWarnings(query, ORG, 10, NOW, 1)).toEqual({
      warnings: [{ sloId: SLO, name: 'API availability', ruleId: 'x1-3d', windowMs: 72 * HOUR, factor: 1, rate: 1 }],
      more: 1,
    });
    const calm = db([slo()], { [72 * HOUR]: [399, 400] });
    expect(await sloWarnings(calm.query, ORG, 10, NOW, 5)).toEqual({ warnings: [], more: 0 });
  });
});

describe('burnCounts', () => {
  it('availability from the minute aggregate, latency from the raw results with the threshold; windows end at toMs', async () => {
    const { query, statements } = fakeQuery(() => NOW, () => [{ good_0: '5', total_0: '7', good_1: '0', total_1: '0' }]);
    expect(await burnCounts(query, { kind: 'availability', checkIds: [CHECK], thresholdMs: null }, TO, [HOUR, 6 * HOUR])).toEqual([
      { windowMs: HOUR, bad: 2, total: 7 },
      { windowMs: 6 * HOUR, bad: 0, total: 0 },
    ]);
    expect(statements[0]?.sql).toContain('FROM check_results_1m_of_org');
    expect(statements[0]?.values).toEqual([new Date(TO - 6 * HOUR), new Date(TO), [CHECK], new Date(TO - HOUR), new Date(TO - 6 * HOUR)]);
    await burnCounts(query, { kind: 'latency', checkIds: [CHECK], thresholdMs: 250 }, TO, [HOUR, 6 * HOUR]);
    expect(statements[1]?.sql).toContain('FROM check_results_of_org');
    expect(statements[1]?.sql).toContain('latency_ms < $6');
    expect(statements[1]?.values.at(-1)).toBe(250);
  });

  it('refuses bad windows and counts it cannot read; an SLI without checks counts nothing', async () => {
    const { query } = fakeQuery(() => NOW, () => [{ good_0: '8', total_0: '7' }]);
    const sli = { kind: 'availability' as const, checkIds: [CHECK], thresholdMs: null };
    await expect(burnCounts(query, sli, TO, [HOUR])).rejects.toThrow('more good');
    await expect(burnCounts(query, sli, TO, [HOUR, HOUR])).rejects.toThrow(RangeError);
    await expect(burnCounts(query, sli, TO, [8 * 24 * HOUR])).rejects.toThrow(RangeError);
    await expect(burnCounts(query, sli, Number.NaN, [HOUR])).rejects.toThrow(RangeError);
    await expect(burnCounts(query, { kind: 'latency', checkIds: [CHECK], thresholdMs: null }, TO, [HOUR])).rejects.toThrow(RangeError);
    const text = fakeQuery(() => NOW, () => [{ good_0: 1, total_0: '2' }]);
    await expect(burnCounts(text.query, sli, TO, [HOUR])).rejects.toThrow('count');
    expect(await burnCounts(query, { ...sli, checkIds: [] }, TO, [HOUR])).toEqual([{ windowMs: HOUR, bad: 0, total: 0 }]);
  });
});

describe('SloBurnJob', () => {
  it('refuses a policy that is not one', () => {
    const base = { system: { system: () => Promise.reject(new Error('x')) }, app: { tenant: () => Promise.reject(new Error('x')) }, logger: memoryLogger() };
    expect(() => new SloBurnJob({ ...base, policy: { audience: 'critical_route', minEvents: 0 } })).toThrow(RangeError);
    expect(() => new SloBurnJob({ ...base, policy: { audience: 'everyone' as 'admins', minEvents: 10 } })).toThrow(RangeError);
  });
});
