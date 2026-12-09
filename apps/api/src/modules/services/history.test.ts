// The history of a service (S3/K6, T-342) without a database: the window, the cursor, the day cells, the merge of the four sources
// into one page, and who sees a change of a check. The SQL runs in history.integration.ts.
import { describe, expect, it } from 'vitest';
import {
  belowCursor,
  changedFields,
  changeOf,
  checkChangeVisible,
  compareKeys,
  countOf,
  decodeHistoryCursor,
  encodeHistoryCursor,
  envListOf,
  type HistoryKey,
  historyDays,
  historyWindow,
  type Keyed,
  mergePage,
} from './history.ts';

const DAY = 24 * 3600 * 1000;
const NOW = new Date('2026-12-09T15:30:00.000Z');
const PROD = '0190a5b0-0000-7000-8000-00000000000a';
const DEV = '0190a5b0-0000-7000-8000-00000000000b';
const id = (n: number): string => `0190a5b0-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
const PARAMS = { downBelowMilli: 95_000 };

describe('the window', () => {
  it('defaults to the 91 UTC days up to today, ending now', () => {
    const { from, to } = historyWindow({ from: undefined, to: undefined, now: NOW });
    expect(to).toEqual(NOW);
    expect(from.toISOString()).toBe('2026-09-10T00:00:00.000Z');
    expect(historyDays([], from, to, NOW, PARAMS).days).toHaveLength(91);
  });

  it('a `to` exactly at midnight ends with the day before', () => {
    const to = new Date('2026-12-09T00:00:00.000Z');
    const { from } = historyWindow({ from: undefined, to, now: NOW });
    const days = historyDays([], from, to, NOW, PARAMS).days;
    expect(days).toHaveLength(91);
    expect(days.at(-1)?.date).toBe('2026-12-08');
  });

  it('refuses an empty or reversed window and one longer than 400 days; exactly 400 days pass', () => {
    expect(() => historyWindow({ from: NOW, to: NOW, now: NOW })).toThrow(/from must be before to/);
    expect(() => historyWindow({ from: new Date(NOW.getTime() + 1), to: NOW, now: NOW })).toThrow(/from must be before to/);
    expect(() => historyWindow({ from: new Date(NOW.getTime() - 400 * DAY), to: NOW, now: NOW })).not.toThrow();
    expect(() => historyWindow({ from: new Date(NOW.getTime() - 400 * DAY - 1), to: NOW, now: NOW })).toThrow(/longer than 400 days/);
  });

  it('the window of the cursor is kept unless the request names one', () => {
    const cursor = { from: new Date('2026-01-01T00:00:00.000Z'), to: new Date('2026-02-01T00:00:00.000Z') };
    expect(historyWindow({ from: undefined, to: undefined, now: NOW }, cursor)).toEqual(cursor);
    const asked = new Date('2026-01-15T00:00:00.000Z');
    expect(historyWindow({ from: asked, to: undefined, now: NOW }, cursor)).toEqual({ from: asked, to: cursor.to });
  });
});

describe('the cursor', () => {
  const c = { from: new Date('2026-01-01T00:00:00.000Z'), to: NOW, at: new Date('2026-05-05T05:05:05.005Z'), kind: 'deploy' as const, id: id(7) };

  it('round-trips exactly', () => {
    expect(decodeHistoryCursor(encodeHistoryCursor(c))).toEqual(c);
  });

  it('refuses anything else', () => {
    const enc = (parts: unknown): string => Buffer.from(JSON.stringify(parts), 'utf8').toString('base64url');
    const good = ['h1', c.from.toISOString(), c.to.toISOString(), c.at.toISOString(), 'deploy', c.id];
    expect(() => decodeHistoryCursor(enc(good))).not.toThrow();
    for (const bad of [
      enc(['h2', ...good.slice(1)]),
      enc([...good, 'x']),
      enc(good.slice(0, 5)),
      enc(['h1', '2026-01-01T00:00:00Z', ...good.slice(2)]),
      enc(['h1', '2026-02-30T00:00:00.000Z', ...good.slice(2)]),
      enc([...good.slice(0, 4), 'note', c.id]),
      enc([...good.slice(0, 5), 'not-a-uuid']),
      enc({ a: 1 }),
      'not base64!',
      Buffer.from('{', 'utf8').toString('base64url'),
    ]) {
      expect(() => decodeHistoryCursor(bad), bad).toThrow(/cursor is not valid/);
    }
  });
});

describe('day cells', () => {
  const from = new Date('2026-12-07T00:00:00.000Z');
  const to = NOW;
  const at = (day: string): number => Date.parse(`${day}T00:00:00.000Z`);

  it('none without data, up without failure, degraded at exactly the line, down below it', () => {
    const counts = [
      { day: at('2026-12-07'), valid: 100, failed: 0 },
      { day: at('2026-12-08'), valid: 100, failed: 5 },
      { day: at('2026-12-09'), valid: 10_000, failed: 501 },
    ];
    const { days, uptime } = historyDays(counts, new Date('2026-12-06T00:00:00.000Z'), to, NOW, PARAMS);
    expect(days.map((d) => [d.date, d.state])).toEqual([
      ['2026-12-06', 'none'],
      ['2026-12-07', 'up'],
      ['2026-12-08', 'degraded'],
      ['2026-12-09', 'down'],
    ]);
    expect(days.map((d) => d.uptime)).toEqual([null, 100, 95, 94.99]);
    // (100 + 95 + 9499) / 10200, cut, never rounded up
    expect(uptime).toBe(95.03);
  });

  it('only the day still running is partial; counts outside the window are ignored; failures never exceed the results', () => {
    const counts = [
      { day: at('2026-12-01'), valid: 10, failed: 10 },
      { day: at('2026-12-08'), valid: 4, failed: 9 },
    ];
    const { days, uptime } = historyDays(counts, from, to, NOW, PARAMS);
    expect(days.map((d) => d.partial)).toEqual([false, false, true]);
    expect(days[1]).toMatchObject({ state: 'down', uptime: 0 });
    expect(uptime).toBe(0);
  });

  it('two rows of the same day add up', () => {
    const { days } = historyDays([{ day: at('2026-12-08'), valid: 1, failed: 0 }, { day: at('2026-12-08'), valid: 1, failed: 1 }], from, to, NOW, PARAMS);
    expect(days[1]).toMatchObject({ uptime: 50, state: 'down' });
  });

  it('a count of the database is a safe non-negative integer or the answer is refused', () => {
    expect(countOf('12')).toBe(12);
    expect(countOf(3)).toBe(3);
    expect(countOf(null)).toBe(0);
    for (const bad of ['-1', 'NaN', '1.5', 1.5, -2, 'x', Number.MAX_SAFE_INTEGER + 2, {}]) expect(() => countOf(bad), JSON.stringify(bad)).toThrow(/not a count/);
  });
});

describe('one page from four sources', () => {
  const t = (minute: number): Date => new Date(Date.UTC(2026, 11, 1, 0, minute));
  const row = (kind: HistoryKey['kind'], minute: number, n: number): Keyed<string> => ({ key: { at: t(minute), kind, id: id(n) }, item: `${kind}@${String(minute)}#${String(n)}` });
  const all = (): true => true;

  it('newest first; at the same instant incidents, deploys, maintenance, check changes; then the higher id', () => {
    const rows = [row('check_change', 5, 1), row('deploy', 5, 1), row('incident', 5, 1), row('maintenance', 5, 1), row('deploy', 5, 2), row('deploy', 6, 1)];
    expect([...rows].sort((a, b) => compareKeys(a.key, b.key)).map((r) => r.item)).toEqual([
      'deploy@6#1',
      'incident@5#1',
      'deploy@5#2',
      'deploy@5#1',
      'maintenance@5#1',
      'check_change@5#1',
    ]);
  });

  it('a source that has more rows than the page cuts the others at its last row', () => {
    // deploys are full (3 rows for a page of 2): rows of other sources older than its last row may be missing, so they wait.
    const deploys = [row('deploy', 50, 1), row('deploy', 40, 2), row('deploy', 30, 3)];
    const incidents = [row('incident', 45, 4), row('incident', 10, 5)];
    const page = mergePage([incidents, deploys], 2, all);
    expect(page.rows.map((r) => r.item)).toEqual(['deploy@50#1', 'incident@45#4']);
    expect(page.next).toEqual(page.rows[1]?.key);
    const short = mergePage([incidents, deploys], 5, all);
    expect(short.rows.map((r) => r.item)).toEqual(['deploy@50#1', 'incident@45#4', 'deploy@40#2', 'deploy@30#3', 'incident@10#5']);
    expect(short.next).toBeNull();
  });

  it('hidden rows make a page short, and the next page starts below the boundary, never above it', () => {
    const changes = [row('check_change', 50, 1), row('check_change', 40, 2), row('check_change', 30, 3)];
    const deploys = [row('deploy', 20, 4)];
    const page = mergePage<string>([changes, deploys], 2, (r) => r.key.kind !== 'check_change');
    // The changes are full (3 > 2), so the deploy at 20 lies below the boundary (30) and is not taken yet.
    expect(page.rows).toEqual([]);
    expect(page.next).toEqual(changes[2]?.key);
    // Nothing full: everything visible is taken and there is no next page.
    const last = mergePage<string>([changes.slice(0, 2), deploys], 2, (r) => r.key.kind !== 'check_change');
    expect(last.rows.map((r) => r.item)).toEqual(['deploy@20#4']);
    expect(last.next).toBeNull();
  });

  it('the cursor condition of a source follows its rank against the cursor', () => {
    const cursor = { at: t(5), kind: 'deploy' as const, id: id(9) };
    const params: unknown[] = ['org'];
    expect(belowCursor('at', 'id', 'check_change', cursor, params)).toBe('at <= $2');
    expect(belowCursor('started_at', 'id', 'incident', cursor, params)).toBe('started_at < $3');
    expect(belowCursor('at', 'id', 'deploy', cursor, params)).toBe('(at < $4 OR (at = $4 AND id < $5::uuid))');
    expect(params).toEqual(['org', t(5), t(5), t(5), id(9)]);
    expect(belowCursor('at', 'id', 'deploy', undefined, params)).toBe('TRUE');
    expect(params).toHaveLength(5);
  });
});

describe('changes of checks', () => {
  const company = [PROD, DEV];
  const service = [PROD, DEV];
  const limited = { subject: { role: 'viewer', envScope: [DEV] }, companyEnvIds: company, serviceEnvIds: service, envIds: [DEV], narrowed: false };
  const everyone = { subject: { role: 'viewer', envScope: null }, companyEnvIds: company, serviceEnvIds: service, envIds: [PROD, DEV], narrowed: false };

  it('a limited member sees a change of a check that runs in one of its environments (own list or that of the service)', () => {
    expect(checkChangeVisible({ kind: 'http', envIds: [PROD], gone: false }, limited)).toBe(false);
    expect(checkChangeVisible({ kind: 'http', envIds: [DEV], gone: true }, limited)).toBe(true);
    expect(checkChangeVisible({ kind: 'http', envIds: null, gone: false }, limited)).toBe(true);
    expect(checkChangeVisible({ kind: 'http', envIds: null, gone: false }, { ...limited, serviceEnvIds: [PROD] })).toBe(false);
  });

  it('a check whose environments are unknown: only for a caller of every environment who did not ask for one', () => {
    const unknown = { kind: null, envIds: undefined, gone: true };
    expect(checkChangeVisible(unknown, limited)).toBe(false);
    expect(checkChangeVisible(undefined, limited)).toBe(false);
    expect(checkChangeVisible(unknown, everyone)).toBe(true);
    expect(checkChangeVisible(unknown, { ...everyone, envIds: [PROD], narrowed: true })).toBe(false);
    // with `env`, a known check of the other environment is not shown either
    expect(checkChangeVisible({ kind: 'http', envIds: [DEV], gone: false }, { ...everyone, envIds: [PROD], narrowed: true })).toBe(false);
  });

  it('created, updated, deleted from the shape of the entry; names of changed settings only', () => {
    expect(changeOf(false, true)).toBe('created');
    expect(changeOf(true, false)).toBe('deleted');
    expect(changeOf(true, true)).toBe('updated');
    expect(changeOf(false, false)).toBe('updated');
    expect(changedFields(['interval_s', 'config', 'interval_s', 'Bad Key', 'x'.repeat(65), 7, 'a-b'])).toEqual(['config', 'interval_s']);
    expect(changedFields(Array.from({ length: 80 }, (_, i) => `f${String(i).padStart(2, '0')}`))).toHaveLength(50);
    expect(changedFields('config')).toEqual([]);
  });

  it('environment lists: null stays null, uuids are lowered, anything else is unknown', () => {
    expect(envListOf(null)).toBeNull();
    expect(envListOf([PROD.toUpperCase()])).toEqual([PROD]);
    expect(envListOf([PROD, 'x'])).toBeUndefined();
    expect(envListOf('{}')).toBeUndefined();
    expect(envListOf(undefined)).toBeUndefined();
  });
});
