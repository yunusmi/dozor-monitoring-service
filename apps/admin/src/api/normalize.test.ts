import { describe, expect, it } from 'vitest';
import { FAKE_COMPANIES, FAKE_HEALTH, FAKE_ORG, FAKE_SIGNUPS, FAKE_TOTALS } from './fake';
import { normalizeCompanies, normalizeHealth, normalizeOpenFlags, normalizeSignups, normalizeTotals, worstState } from './normalize';
import { AdminApiError, MAX_PAGE, MAX_PROBES } from './types';

const invalid = (fn: () => unknown): void => {
  expect(fn).toThrow(AdminApiError);
  try {
    fn();
  } catch (error) {
    expect(error).toMatchObject({ code: 'invalid_response' });
  }
};

const health = (components: unknown, extra: object = {}): unknown => ({ state: 'ok', components, unmonitored: [], checked_at: '2026-12-24T09:00:00.000Z', ...extra });
const page = (companies: unknown, extra: object = {}): unknown => ({ totals: FAKE_TOTALS, companies, next_cursor: null, window_days: 30, ...extra });
const ORG = FAKE_ORG.company;
const X = '0b6f2c1e-2222-4a8e-9a51-000000000001';
const uid = (i: number): string => `0b6f2c1e-3333-4a8e-9a51-${String(i).padStart(12, '0')}`;

describe('worstState', () => {
  it('ranks down > unknown > degraded > ok', () => {
    expect(worstState(['ok', 'degraded'])).toBe('degraded');
    expect(worstState(['degraded', 'unknown'])).toBe('unknown');
    expect(worstState(['unknown', 'down', 'ok'])).toBe('down');
    expect(worstState(['ok', 'ok'])).toBe('ok');
  });
  it('nothing known is unknown, not ok', () => {
    expect(worstState([])).toBe('unknown');
  });
});

describe('normalizeHealth (HealthSnapshot of the contract)', () => {
  it('reads the fake snapshot with the unseen parts and the time', () => {
    const snapshot = normalizeHealth(FAKE_HEALTH);
    expect(snapshot.components).toHaveLength(6);
    expect(snapshot.components.find((c) => c.name === 'agents')).toEqual({ name: 'agents', state: 'degraded', code: 'agents_offline' });
    expect(snapshot.components.find((c) => c.name === 'api')).toEqual({ name: 'api', state: 'ok', code: null });
    expect(snapshot.state).toBe('unknown');
    expect(snapshot.unmonitored).toEqual(['workers', 'notifier', 'redis', 'rabbitmq', 'disk']);
    expect(snapshot.checkedAt?.toISOString()).toBe('2026-12-24T09:00:00.000Z');
  });

  it('no components is unknown, never ok, even when the answer claims ok', () => {
    expect(normalizeHealth(health([])).state).toBe('unknown');
  });

  it('the reported overall state cannot be better than the parts', () => {
    expect(normalizeHealth(health([{ name: 'redis', state: 'down', code: 'refused' }])).state).toBe('down');
  });

  it('a missing or odd overall state is unknown at best', () => {
    expect(normalizeHealth(health([{ name: 'api', state: 'ok' }], { state: undefined })).state).toBe('unknown');
    expect(normalizeHealth(health([{ name: 'api', state: 'ok' }], { state: 'fine' })).state).toBe('unknown');
  });

  it('an unreadable state of a part is unknown with a fixed code, not ok', () => {
    for (const state of [undefined, null, 'OK', 'healthy', 1, {}]) {
      expect(normalizeHealth(health([{ name: 'api', state }])).components[0]).toEqual({ name: 'api', state: 'unknown', code: 'report_invalid' });
    }
  });

  it('a problem without a valid code gets `unspecified`; free text never reaches the screen', () => {
    const [part] = normalizeHealth(health([{ name: 'api', state: 'down', code: 'connect to 10.0.0.5 failed' }])).components;
    expect(part).toEqual({ name: 'api', state: 'down', code: 'unspecified' });
  });

  it('a code on an ok part is dropped', () => {
    expect(normalizeHealth(health([{ name: 'api', state: 'ok', code: 'timeout' }])).components[0]?.code).toBeNull();
  });

  it('an unreadable time is null, not "now"', () => {
    for (const checked_at of [undefined, 'yesterday', 5, 'x'.repeat(41)]) expect(normalizeHealth(health([], { checked_at })).checkedAt).toBeNull();
  });

  it('rejects an answer that cannot be trusted as a whole', () => {
    invalid(() => normalizeHealth(null));
    invalid(() => normalizeHealth('x'));
    invalid(() => normalizeHealth({ state: 'ok', unmonitored: [] }));
    invalid(() => normalizeHealth(health({})));
    invalid(() => normalizeHealth(health([null])));
    invalid(() => normalizeHealth(health([{ name: 'Bad Name', state: 'ok' }])));
    invalid(() => normalizeHealth(health([{ name: 'a'.repeat(41), state: 'ok' }])));
    invalid(() => normalizeHealth(health([{ name: 'api', state: 'ok' }, { name: 'api', state: 'down' }])));
  });

  it('the list of unseen parts is required: missing or malformed is not "every part is seen"', () => {
    invalid(() => normalizeHealth(health([{ name: 'api', state: 'ok' }], { unmonitored: undefined })));
    invalid(() => normalizeHealth(health([{ name: 'api', state: 'ok' }], { unmonitored: 'redis' })));
    invalid(() => normalizeHealth(health([{ name: 'api', state: 'ok' }], { unmonitored: ['Redis Host 10.0.0.1'] })));
    invalid(() => normalizeHealth(health([{ name: 'api', state: 'ok' }], { unmonitored: [1] })));
    expect(normalizeHealth(health([], { unmonitored: ['redis', 'redis'] })).unmonitored).toEqual(['redis']);
  });

  it('exactly at the part limit passes, one more is rejected', () => {
    const parts = (n: number): unknown[] => Array.from({ length: n }, (_, i) => ({ name: `p${String(i)}`, state: 'ok' }));
    expect(normalizeHealth(health(parts(MAX_PROBES))).state).toBe('ok');
    invalid(() => normalizeHealth(health(parts(MAX_PROBES + 1))));
    const names = Array.from({ length: MAX_PROBES + 1 }, (_, i) => `u${String(i)}`);
    invalid(() => normalizeHealth(health([], { unmonitored: names })));
  });
});

describe('normalizeTotals (PlatformTotals of the contract)', () => {
  it('reads every total under its contract name', () => {
    expect(normalizeTotals(FAKE_TOTALS)).toEqual({
      companies: 1284,
      companiesNew: 86,
      newDays: 30,
      companiesDeleting: 3,
      activeBySessions: 812,
      activeByChanges: 790,
      activeDays: 7,
      deliveries: FAKE_TOTALS.deliveries,
      deliveriesHours: 24,
      load: [
        { region: 'ru', checks: 2100, runsPerMinute: 23780 },
        { region: 'eu', checks: 1500, runsPerMinute: 17220 },
      ],
    });
  });

  it('the old assumed names of T-087 are not read (activeCompanies7d, alerts24h, checksPerMinute)', () => {
    const totals = normalizeTotals({ companies: 5, activeCompanies7d: 3, alerts24h: 9, checksPerMinute: 100 });
    expect(totals).toMatchObject({ companies: 5, activeBySessions: null, activeByChanges: null, deliveries: null, load: null });
  });

  it('a count we cannot read is null, never 0; a window below one day is unreadable', () => {
    const totals = normalizeTotals({ companies: '5', companies_new: -1, new_days: 0, active_by_sessions: 1.5, active_days: NaN, deliveries_hours: Infinity });
    expect(totals).toMatchObject({ companies: null, companiesNew: null, newDays: null, activeBySessions: null, activeDays: null, deliveriesHours: null });
    expect(normalizeTotals(undefined).companies).toBeNull();
  });

  it('one unreadable row makes its whole list unknown (a partial sum would understate)', () => {
    expect(normalizeTotals({ deliveries: [...FAKE_TOTALS.deliveries, { channel: 'push', status: 'sent', deliveries: -1 }] }).deliveries).toBeNull();
    expect(normalizeTotals({ deliveries: [{ channel: '', status: 'sent', deliveries: 1 }] }).deliveries).toBeNull();
    expect(normalizeTotals({ load: [{ region: 'ru', checks: 1, runs_per_minute: NaN }] }).load).toBeNull();
    expect(normalizeTotals({ load: [{ region: 'ru', checks: 1, runs_per_minute: -0.5 }] }).load).toBeNull();
    expect(normalizeTotals({ load: 'ru' }).load).toBeNull();
  });

  it('an empty list is a real empty list; fractions of runs per minute are kept', () => {
    expect(normalizeTotals({ deliveries: [], load: [] })).toMatchObject({ deliveries: [], load: [] });
    expect(normalizeTotals({ load: [{ region: 'eu', checks: 1, runs_per_minute: 0.2 }] }).load).toEqual([{ region: 'eu', checks: 1, runsPerMinute: 0.2 }]);
  });

  it('lists above their contract bound are unknown', () => {
    const many = Array.from({ length: 201 }, () => ({ channel: 'push', status: 'sent', deliveries: 1 }));
    expect(normalizeTotals({ deliveries: many }).deliveries).toBeNull();
    expect(normalizeTotals({ deliveries: many.slice(0, 200) }).deliveries).toHaveLength(200);
  });
});

describe('normalizeCompanies (CompaniesResponse of the contract)', () => {
  it('reads the fake page under the contract names', () => {
    const answer = normalizeCompanies(FAKE_COMPANIES);
    expect(answer.companies).toHaveLength(6);
    expect(answer.companies[0]).toEqual({
      id: FAKE_ORG.company,
      name: 'CompanyApp',
      slug: 'companyapp',
      inactiveDays: null,
      region: 'ru',
      deleting: false,
      members: 6,
      checks: 41,
      incidents: 4,
      alerts: 12,
      state: 'active',
      flags: [],
    });
    expect(answer.companies[3]?.state).toBe('inactive');
    expect(answer.companies[5]?.flags).toEqual(['port_scan', 'check_burst']);
    expect(answer.nextCursor).toBeNull();
    expect(answer.windowDays).toBe(30);
    expect(answer.totals.companies).toBe(1284);
  });

  it('the old assumed names are not read: incidents30d, inactive_30d', () => {
    const [row] = normalizeCompanies(page([{ id: X, name: 'X', incidents30d: 4, state: 'inactive_30d', flags: [] }])).companies;
    expect(row).toMatchObject({ incidents: null, state: 'unknown' });
  });

  it('a count we cannot read is null, never 0', () => {
    const row = { id: X, name: 'X', checks: NaN, members: -1, incidents: 1.5, alerts: '3', region: 'mars', state: 'weird', deleting: 'no' };
    const [company] = normalizeCompanies(page([row])).companies;
    expect(company).toMatchObject({ checks: null, members: null, incidents: null, alerts: null, region: null, state: 'unknown', deleting: null });
  });

  it('zero is a real zero', () => {
    const [company] = normalizeCompanies(page([{ id: X, name: 'X', checks: 0, members: 0, incidents: 0, alerts: 0 }])).companies;
    expect(company).toMatchObject({ checks: 0, members: 0, incidents: 0, alerts: 0 });
  });

  it('an unknown or malformed flag is shown as the generic mark, never as clean', () => {
    const flagsOf = (flags: unknown): unknown => normalizeCompanies(page([{ id: X, name: 'X', flags }])).companies[0]?.flags;
    expect(flagsOf(['port_scan', 'new_flag'])).toEqual(['port_scan', 'signals_invalid']);
    expect(flagsOf('port_scan')).toEqual(['signals_invalid']);
    expect(flagsOf(['port_scan', 'port_scan'])).toEqual(['port_scan']);
    expect(flagsOf(undefined)).toEqual(['signals_invalid']);
    expect(flagsOf(null)).toEqual(['signals_invalid']);
    expect(flagsOf([])).toEqual([]);
    expect(flagsOf(Array.from({ length: 1000 }, () => 'port_scan'))).toEqual(['port_scan', 'signals_invalid']);
  });

  it('copies known aggregates only: details of checks do not pass through', () => {
    const [company] = normalizeCompanies(
      page([{ id: X, name: 'X', checks: 3, checkList: [{ url: 'https://secret.example' }], address: '10.1.2.3', owner: 'a@b.c', last_seen_at: '2026-01-01T00:00:00Z' }]),
    ).companies;
    expect(JSON.stringify(company)).not.toMatch(/secret|10\.1\.2\.3|a@b\.c/);
    expect(Object.keys(company ?? {}).sort()).toEqual(['alerts', 'checks', 'deleting', 'flags', 'id', 'inactiveDays', 'incidents', 'members', 'name', 'region', 'slug', 'state']);
  });

  it('rejects rows without id or name, duplicate ids and a non-list', () => {
    invalid(() => normalizeCompanies(undefined));
    invalid(() => normalizeCompanies(page('x')));
    invalid(() => normalizeCompanies(page([{ name: 'X' }])));
    invalid(() => normalizeCompanies(page([{ id: X }])));
    // The id is a uuid like every other id of the operator API.
    for (const id of ['x', '0', `${X}x`, 5]) invalid(() => normalizeCompanies(page([{ id, name: 'X' }])));
    invalid(() => normalizeCompanies(page([{ id: X, name: 'A' }, { id: X.toUpperCase(), name: 'B' }])));
    expect(normalizeCompanies(page([{ id: X.toUpperCase(), name: 'A' }])).companies[0]?.id).toBe(X);
    invalid(() => normalizeCompanies(page([{ id: X, name: '  ' }])));
    invalid(() => normalizeCompanies(page([{ id: X, name: 'A' }, { id: X, name: 'B' }])));
  });

  it('next_cursor: a uuid or null; missing or anything else is not read as "the last page"', () => {
    expect(normalizeCompanies(page([], { next_cursor: ORG })).nextCursor).toBe(ORG);
    expect(normalizeCompanies(page([], { next_cursor: null })).nextCursor).toBeNull();
    for (const next_cursor of [undefined, '', 'abc', 5, false, {}]) invalid(() => normalizeCompanies(page([], { next_cursor })));
  });

  it('a page above the server limit is refused; exactly at it passes', () => {
    const rows = (n: number): unknown[] => Array.from({ length: n }, (_, i) => ({ id: uid(i), name: `c${String(i)}`, flags: [] }));
    expect(normalizeCompanies(page(rows(MAX_PAGE))).companies).toHaveLength(MAX_PAGE);
    invalid(() => normalizeCompanies(page(rows(MAX_PAGE + 1))));
  });

  it('an unreadable window is null (the column says "Incid." without a number)', () => {
    for (const window_days of [undefined, 0, -3, 1.5, '30']) expect(normalizeCompanies(page([], { window_days })).windowDays).toBeNull();
  });
});

describe('normalizeSignups (SignupsResponse of the contract)', () => {
  it('reads the fake page', () => {
    const answer = normalizeSignups(FAKE_SIGNUPS);
    expect(answer.items).toHaveLength(2);
    expect(answer.items[0]).toEqual({
      orgId: FAKE_ORG.scanner,
      name: null,
      slug: null,
      createdAt: new Date('2026-12-24T09:00:00.000Z'),
      addressKnown: true,
      companiesFromAddress: 4,
      checksInFirstWindow: 200,
      refusedTargets: null,
      flags: ['many_companies_same_address', 'check_burst'],
      flagsUnreadable: false,
    });
    expect(answer.thresholds).toEqual({ companiesPerAddress: 3, checksInFirstWindow: 100, refusedTargets: 20, firstWindowHours: 1, lookbackDays: 30 });
    expect(answer.nextCursor).toBeNull();
  });

  it('a row without a valid org id is refused (the id goes into the path of a change)', () => {
    const base = { created_at: '2026-12-24T09:00:00Z', flags: [] };
    for (const org_id of [undefined, 'x', `${ORG}/../x`, 5]) invalid(() => normalizeSignups({ items: [{ ...base, org_id }], next_cursor: null, thresholds: {} }));
    invalid(() => normalizeSignups({ items: [{ ...base, org_id: ORG }, { ...base, org_id: ORG.toUpperCase() }], next_cursor: null, thresholds: {} }));
  });

  it('missing flags are not clean; unreadable counts and thresholds are null', () => {
    const [row] = normalizeSignups({ items: [{ org_id: ORG, checks_in_first_window: -1, refused_targets: 'n/a' }], next_cursor: null, thresholds: { first_window_hours: 0 } }).items;
    expect(row).toMatchObject({ flags: [], flagsUnreadable: true, checksInFirstWindow: null, refusedTargets: null, addressKnown: null, createdAt: null });
    expect(normalizeSignups({ items: [], next_cursor: null, thresholds: { first_window_hours: 0.5 } }).thresholds.firstWindowHours).toBe(0.5);
    expect(normalizeSignups({ items: [], next_cursor: null }).thresholds.lookbackDays).toBeNull();
  });

  it('flags the server did not name are a warning (flagsUnreadable), never a flag to act on', () => {
    const flagsOf = (flags: unknown) => {
      const [row] = normalizeSignups({ items: [{ org_id: ORG, flags }], next_cursor: null, thresholds: {} }).items;
      return { flags: row?.flags, unreadable: row?.flagsUnreadable };
    };
    expect(flagsOf(['port_scan'])).toEqual({ flags: ['port_scan'], unreadable: false });
    expect(flagsOf([])).toEqual({ flags: [], unreadable: false });
    // The server's own signals_invalid (malformed signals) is a real flag of the server.
    expect(flagsOf(['signals_invalid'])).toEqual({ flags: ['signals_invalid'], unreadable: false });
    expect(flagsOf(['port_scan', 'new_flag'])).toEqual({ flags: ['port_scan'], unreadable: true });
    for (const flags of [undefined, null, 'port_scan', {}]) expect(flagsOf(flags)).toEqual({ flags: [], unreadable: true });
    expect(flagsOf(Array.from({ length: 1000 }, () => 'port_scan'))).toEqual({ flags: ['port_scan'], unreadable: true });
  });

  it('the list, its bound and the cursor are required', () => {
    invalid(() => normalizeSignups({ next_cursor: null }));
    invalid(() => normalizeSignups({ items: [] }));
    invalid(() => normalizeSignups({ items: Array.from({ length: MAX_PAGE + 1 }, () => ({})), next_cursor: null }));
  });
});

describe('normalizeOpenFlags (AbuseFlagsResponse of the contract)', () => {
  const item = (extra: object = {}) => ({ org_id: ORG, flag: 'port_scan', created_at: '2026-12-24T09:00:00Z', cleared_at: null, cleared_by: null, ...extra });

  it('reads open flags and truncated', () => {
    expect(normalizeOpenFlags({ items: [item()], truncated: true })).toEqual({
      items: [{ orgId: ORG, name: null, slug: null, flag: 'port_scan', createdAt: new Date('2026-12-24T09:00:00Z') }],
      truncated: true,
    });
    expect(normalizeOpenFlags({ items: [], truncated: false })).toEqual({ items: [], truncated: false });
  });

  it('"are there more" unreadable is refused, not read as "no"', () => {
    for (const truncated of [undefined, null, 'false', 0]) invalid(() => normalizeOpenFlags({ items: [], truncated }));
  });

  it('a flag the panel cannot name or act on, a cleared one, or a repeat refuses the list', () => {
    invalid(() => normalizeOpenFlags({ items: [item({ flag: 'new_flag' })], truncated: false }));
    invalid(() => normalizeOpenFlags({ items: [item({ org_id: 'x' })], truncated: false }));
    invalid(() => normalizeOpenFlags({ items: [item({ cleared_at: '2026-12-24T10:00:00Z' })], truncated: false }));
    invalid(() => normalizeOpenFlags({ items: [item({ cleared_at: undefined })], truncated: false }));
    invalid(() => normalizeOpenFlags({ items: [item(), item({ org_id: ORG.toUpperCase() })], truncated: false }));
    invalid(() => normalizeOpenFlags({ items: Array.from({ length: 501 }, () => item()), truncated: false }));
  });
});
