import { CreateCheckRequest } from '@dozor/contracts/checks';
import { assertCheckBody, assertProbeBody, type HttpCheckBody } from './contract';
import { describe, expect, it } from 'vitest';
import { companyNameProblem, currentVerdict, customEnv, nameFromUrl, parseAddress, PRESET_ENVS, rowProblem, savableRows, slugPreview, splitPasted, zoneProblem, type RowResult, type ServiceRow } from './rules';

const row = (id: number, name: string, url: string): ServiceRow => ({ id, name, url });

describe('company', () => {
  it('names: empty, blank and too long are problems', () => {
    expect(companyNameProblem('')).toBe('empty');
    expect(companyNameProblem('   ')).toBe('empty');
    expect(companyNameProblem('a'.repeat(121))).toBe('long');
    expect(companyNameProblem('a'.repeat(120))).toBeNull();
    expect(companyNameProblem('PadelApp')).toBeNull();
  });
  it('the address preview is the slug of the name', () => {
    expect(slugPreview('  PadelApp Club ')).toBe('padelapp-club');
    expect(slugPreview('!!!')).toBe('');
  });
  it('time zones: only IANA names', () => {
    expect(zoneProblem('Europe/Moscow')).toBe(false);
    expect(zoneProblem('Moscow')).toBe(true);
    expect(zoneProblem('')).toBe(true);
  });
  it('a custom environment: key from the name, no duplicates, no empty key', () => {
    expect(customEnv('QA lab', PRESET_ENVS).env).toEqual({ name: 'QA lab', key: 'qa-lab' });
    expect(customEnv('staging', PRESET_ENVS).problem).toBe('duplicate');
    expect(customEnv('Staging', PRESET_ENVS).problem).toBe('duplicate');
    expect(customEnv('!!!', PRESET_ENVS).problem).toBe('invalid');
    expect(customEnv('  ', PRESET_ENVS).problem).toBe('invalid');
  });
});

describe('addresses', () => {
  it('http:// is refused, also for a public host', () => {
    expect(parseAddress('http://auth.padelapp.club/api')).toEqual({ ok: false, problem: 'https' });
  });
  it('https with a path gives base, host, port and path', () => {
    expect(parseAddress('https://auth.padelapp.club/api')).toEqual({ ok: true, value: { baseUrl: 'https://auth.padelapp.club', host: 'auth.padelapp.club', port: 443, path: '/api' } });
    expect(parseAddress('https://a.example.com:8443')).toEqual({ ok: true, value: { baseUrl: 'https://a.example.com:8443', host: 'a.example.com', port: 8443, path: '/' } });
  });
  it('internal and malformed addresses are refused (the cloud must not knock on them)', () => {
    for (const bad of ['https://10.0.0.5/health', 'https://localhost/', 'https://intranet/health', 'https://[::1]/']) expect(parseAddress(bad)).toEqual({ ok: false, problem: 'internal' });
    for (const bad of ['', '   ', 'auth.padelapp.club', 'ftp://a.example.com', 'https://user:pw@a.example.com/', 'https://a.example.com/x?y=1']) {
      const r = parseAddress(bad);
      expect(r.ok).toBe(false);
    }
  });
  it('a name is suggested from the first label', () => {
    expect(nameFromUrl('https://auth.padelapp.club/api')).toBe('auth');
    expect(nameFromUrl('nonsense')).toBe('');
  });
  it('pasted text: one address per line, blank lines dropped', () => {
    expect(splitPasted('https://a.example.com\r\n\n  https://b.example.com  \n')).toEqual(['https://a.example.com', 'https://b.example.com']);
  });
});

describe('rows', () => {
  it('a row needs a name and a good address; names must differ', () => {
    const rows = [row(1, 'auth', 'https://auth.example.com'), row(2, 'Auth', 'https://auth2.example.com'), row(3, '', 'https://x.example.com'), row(4, 'y', 'http://y.example.com'), row(5, '', '')];
    expect(rowProblem(rows[0] as ServiceRow, rows)).toBe('duplicate');
    expect(rowProblem(rows[1] as ServiceRow, rows)).toBe('duplicate');
    expect(rowProblem(rows[2] as ServiceRow, rows)).toBe('name');
    expect(rowProblem(rows[3] as ServiceRow, rows)).toBe('https');
    expect(rowProblem(rows[4] as ServiceRow, rows)).toBe('empty');
  });
  it('a verdict is about the address that was checked: an edit makes it stale', () => {
    const r = row(1, 'auth', 'https://auth.example.com');
    const ok: RowResult = { verdict: 'ok', latencyMs: 10, forUrl: 'https://auth.example.com' };
    expect(currentVerdict(r, ok).verdict).toBe('ok');
    expect(currentVerdict({ ...r, url: 'https://other.example.com' }, ok).verdict).toBe('idle');
    expect(currentVerdict(r, undefined).verdict).toBe('idle');
  });
  it('only valid rows that answered are saved', () => {
    const rows = [row(1, 'a', 'https://a.example.com'), row(2, 'b', 'https://b.example.com'), row(3, 'c', 'https://c.example.com'), row(4, 'd', 'http://d.example.com')];
    const results = new Map<number, RowResult>([
      [1, { verdict: 'ok', latencyMs: 1, forUrl: 'https://a.example.com' }],
      [2, { verdict: 'down', latencyMs: null, forUrl: 'https://b.example.com' }],
      [3, { verdict: 'ok', latencyMs: 1, forUrl: 'https://stale.example.com' }],
      [4, { verdict: 'ok', latencyMs: 1, forUrl: 'http://d.example.com' }],
    ]);
    expect(savableRows(rows, results).map((r) => r.id)).toEqual([1]);
  });
});

describe('private name spaces are never sent to the cloud', () => {
  it('refuses the private suffixes, also with a port and a path', () => {
    for (const host of ['a.localhost', 'db.local', 'api.internal', 'nas.home.arpa', 'router.lan', 'wiki.intranet', 'erp.corp', 'svc.ns.svc.cluster.local', 'A.INTERNAL']) {
      expect(parseAddress(`https://${host}:8443/health`)).toEqual({ ok: false, problem: 'internal' });
    }
  });
  it('a public host that only looks similar is fine', () => {
    for (const host of ['internal.example.com', 'local.example.com', 'corp-site.example.com']) expect(parseAddress(`https://${host}/`).ok).toBe(true);
  });
});

describe('bodies are checked against the contract before sending', () => {
  it('accepts what the wizard sends and refuses a malformed body', () => {
    const probe = { kind: 'tcp', config: { host: 'a.example.com', port: 443 }, env_id: '00000000-0000-4000-8000-0000000000b1', run_from: 'fra' } as const;
    expect(() => { assertProbeBody(probe); }).not.toThrow();
    expect(() => { assertProbeBody({ ...probe, env_id: 'x' }); }).toThrow();
    const check = { kind: 'http', config: { method: 'GET', path: '/api', expect: { status: '2xx' } }, run_from: ['fra', 'hel'], min_locations: 1 } as const;
    expect(() => { assertCheckBody(check); }).not.toThrow();
    expect(() => { assertCheckBody({ ...check, config: { ...check.config, path: 'api' } }); }).toThrow();
  });

  it('the O3 check keeps its min_locations 1 through the contract (Q-20, T-428)', () => {
    const check: HttpCheckBody = { kind: 'http', config: { method: 'GET', path: '/api', expect: { status: '2xx' } }, run_from: ['fra', 'hel'], min_locations: 1 };
    const parsed = CreateCheckRequest.safeParse(check);
    expect(parsed.success && parsed.data.kind !== 'heartbeat' ? parsed.data.min_locations : 'refused').toBe(1);
  });
});
