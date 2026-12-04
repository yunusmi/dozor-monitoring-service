import { describe, expect, it } from 'vitest';
import { FAKE_COMPANIES, FAKE_HEALTH } from './fake';
import { MAX_COMPANY_ROWS, normalizeCompanies, normalizeHealth, worstState } from './normalize';
import { AdminApiError, MAX_PROBES } from './types';

const invalid = (fn: () => unknown): void => {
  expect(fn).toThrow(AdminApiError);
  try {
    fn();
  } catch (error) {
    expect(error).toMatchObject({ code: 'invalid_response' });
  }
};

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

describe('normalizeHealth', () => {
  it('reads the fake snapshot', () => {
    const snapshot = normalizeHealth(FAKE_HEALTH);
    expect(snapshot.components).toHaveLength(10);
    expect(snapshot.components.find((c) => c.name === 'agents')).toEqual({ name: 'agents', state: 'degraded', code: 'agent_offline' });
    expect(snapshot.components.find((c) => c.name === 'api')).toEqual({ name: 'api', state: 'ok', code: null });
    expect(snapshot.state).toBe('unknown');
  });

  it('no components is unknown, never ok, even when the answer claims ok', () => {
    expect(normalizeHealth({ state: 'ok', components: [] }).state).toBe('unknown');
  });

  it('the reported overall state cannot be better than the parts', () => {
    const snapshot = normalizeHealth({ state: 'ok', components: [{ name: 'redis', state: 'down', code: 'refused' }] });
    expect(snapshot.state).toBe('down');
  });

  it('a missing or odd overall state is unknown at best', () => {
    expect(normalizeHealth({ components: [{ name: 'api', state: 'ok' }] }).state).toBe('unknown');
    expect(normalizeHealth({ state: 'fine', components: [{ name: 'api', state: 'ok' }] }).state).toBe('unknown');
  });

  it('an unreadable state of a part is unknown with a fixed code, not ok', () => {
    for (const state of [undefined, null, 'OK', 'healthy', 1, {}]) {
      expect(normalizeHealth({ state: 'ok', components: [{ name: 'api', state }] }).components[0]).toEqual({ name: 'api', state: 'unknown', code: 'report_invalid' });
    }
  });

  it('a problem without a valid code gets `unspecified`; free text never reaches the screen', () => {
    const [part] = normalizeHealth({ state: 'down', components: [{ name: 'api', state: 'down', code: 'connect to 10.0.0.5 failed' }] }).components;
    expect(part).toEqual({ name: 'api', state: 'down', code: 'unspecified' });
  });

  it('a code on an ok part is dropped', () => {
    expect(normalizeHealth({ state: 'ok', components: [{ name: 'api', state: 'ok', code: 'timeout' }] }).components[0]?.code).toBeNull();
  });

  it('rejects an answer that cannot be trusted as a whole', () => {
    invalid(() => normalizeHealth(null));
    invalid(() => normalizeHealth('x'));
    invalid(() => normalizeHealth({ state: 'ok' }));
    invalid(() => normalizeHealth({ state: 'ok', components: {} }));
    invalid(() => normalizeHealth({ state: 'ok', components: [null] }));
    invalid(() => normalizeHealth({ state: 'ok', components: [{ name: 'Bad Name', state: 'ok' }] }));
    invalid(() => normalizeHealth({ state: 'ok', components: [{ name: 'a'.repeat(41), state: 'ok' }] }));
    invalid(() => normalizeHealth({ state: 'ok', components: [{ name: 'api', state: 'ok' }, { name: 'api', state: 'down' }] }));
  });

  it('exactly at the probe limit passes, one more is rejected', () => {
    const parts = (n: number): unknown[] => Array.from({ length: n }, (_, i) => ({ name: `p${String(i)}`, state: 'ok' }));
    expect(normalizeHealth({ state: 'ok', components: parts(MAX_PROBES) }).state).toBe('ok');
    invalid(() => normalizeHealth({ state: 'ok', components: parts(MAX_PROBES + 1) }));
  });
});

describe('normalizeCompanies', () => {
  it('reads the fake list', () => {
    const overview = normalizeCompanies(FAKE_COMPANIES);
    expect(overview.companies).toHaveLength(6);
    expect(overview.totals).toEqual({ companies: 1284, activeCompanies7d: 812, alerts24h: 3920, checksPerMinute: 41000 });
    expect(overview.companies[5]?.flags).toEqual(['port_scan', 'check_burst']);
    expect(overview.truncated).toBe(false);
  });

  it('a count we cannot read is null, never 0', () => {
    const row = { id: 'x', name: 'X', checks: NaN, members: -1, incidents30d: 1.5, region: 'mars', state: 'weird' };
    const [company] = normalizeCompanies({ totals: { companies: '5', alerts24h: Infinity }, companies: [row] }).companies;
    expect(company).toMatchObject({ checks: null, members: null, incidents30d: null, region: null, state: 'unknown' });
    expect(normalizeCompanies({ totals: { companies: '5' }, companies: [] }).totals).toEqual({ companies: null, activeCompanies7d: null, alerts24h: null, checksPerMinute: null });
  });

  it('zero is a real zero', () => {
    const [company] = normalizeCompanies({ companies: [{ id: 'x', name: 'X', checks: 0, members: 0, incidents30d: 0 }] }).companies;
    expect(company).toMatchObject({ checks: 0, members: 0, incidents30d: 0 });
  });

  it('an unknown or malformed flag is shown as the generic mark, never as clean', () => {
    const flagsOf = (flags: unknown): unknown => normalizeCompanies({ companies: [{ id: 'x', name: 'X', flags }] }).companies[0]?.flags;
    expect(flagsOf(['port_scan', 'new_flag'])).toEqual(['port_scan', 'signals_invalid']);
    expect(flagsOf('port_scan')).toEqual(['signals_invalid']);
    expect(flagsOf(['port_scan', 'port_scan'])).toEqual(['port_scan']);
    expect(flagsOf(undefined)).toEqual(['signals_invalid']);
    expect(flagsOf(null)).toEqual(['signals_invalid']);
    expect(flagsOf([])).toEqual([]);
  });

  it('copies known aggregates only: details of checks do not pass through', () => {
    const [company] = normalizeCompanies({
      companies: [{ id: 'x', name: 'X', checks: 3, checkList: [{ url: 'https://secret.example' }], address: '10.1.2.3', owner: 'a@b.c' }],
    }).companies;
    expect(JSON.stringify(company)).not.toMatch(/secret|10\.1\.2\.3|a@b\.c/);
    expect(Object.keys(company ?? {}).sort()).toEqual(['checks', 'flags', 'id', 'incidents30d', 'members', 'name', 'region', 'slug', 'state']);
  });

  it('rejects rows without id or name, duplicate ids and a non-list', () => {
    invalid(() => normalizeCompanies(undefined));
    invalid(() => normalizeCompanies({ companies: 'x' }));
    invalid(() => normalizeCompanies({ companies: [{ name: 'X' }] }));
    invalid(() => normalizeCompanies({ companies: [{ id: 'x' }] }));
    invalid(() => normalizeCompanies({ companies: [{ id: 'x', name: '  ' }] }));
    invalid(() => normalizeCompanies({ companies: [{ id: 'x', name: 'A' }, { id: 'x', name: 'B' }] }));
  });

  it('cuts the list exactly above the limit and says so', () => {
    const rows = (n: number): unknown[] => Array.from({ length: n }, (_, i) => ({ id: String(i), name: `c${String(i)}` }));
    const exact = normalizeCompanies({ companies: rows(MAX_COMPANY_ROWS) });
    expect(exact.companies).toHaveLength(MAX_COMPANY_ROWS);
    expect(exact.truncated).toBe(false);
    const over = normalizeCompanies({ companies: rows(MAX_COMPANY_ROWS + 1) });
    expect(over.companies).toHaveLength(MAX_COMPANY_ROWS);
    expect(over.truncated).toBe(true);
  });
});
