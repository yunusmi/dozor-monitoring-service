import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../app/public';
import { FAKE_ENVS, sampleServices } from './fake';
import { evaluateSsl, sslDaysLeft } from '@dozor/core/checks';
import { belongsTo, canChange, canCreate, dotOf, groupOf, groupServices, heatCells, matchesQuery, probePlan, probeTarget, rowsOfEnv } from './logic';
import { cleanName, nameProblem, normalizeName } from './nameRules';
import { createHttpServicesSource, parseCheckRows, parseHistory, parseServiceRows } from './source';
import { readServerProblem } from './useServices';

const ROWS = sampleServices();
const GATEWAY = ROWS.find((r) => r.name === 'gateway');
if (GATEWAY === undefined) throw new Error('fixture');
const ENV = FAKE_ENVS[0]?.id ?? '';

describe('pure rules', () => {
  it('groups: known types map to the three groups, an unknown type is never hidden', () => {
    expect(['http', 'cron', 'postgres', 'redis', 'rabbitmq', 'kafka', 'server', 'k8s', 'wasm'].map(groupOf)).toEqual(['apps', 'apps', 'data', 'data', 'data', 'data', 'servers', 'servers', 'apps']);
    expect(groupServices(ROWS).map((g) => [g.id, g.rows.length])).toEqual([['apps', 5], ['data', 3], ['servers', 1]]);
  });

  it('rows of an environment: a row without an entry there is dropped; no environment shows nothing', () => {
    expect(rowsOfEnv(ROWS, ENV)).toHaveLength(ROWS.length);
    expect(rowsOfEnv(ROWS, 'e-other')).toHaveLength(0);
    expect(rowsOfEnv(ROWS, null)).toHaveLength(0);
  });

  it('matchesQuery ignores case and surrounding spaces', () => {
    expect(matchesQuery(GATEWAY, ENV, '  GATEWAY ')).toBe(true);
    expect(matchesQuery(GATEWAY, ENV, 'nope')).toBe(false);
  });

  it('dotOf: only ok is healthy; unknown states are dim', () => {
    expect(dotOf({ state: 'ok', checks: 1 })).toBe('healthy');
    expect(dotOf({ state: 'warning', checks: 1 })).toBe('degraded');
    expect(dotOf({ state: 'critical', checks: 1 })).toBe('problem');
    expect(dotOf({ state: 'maintenance', checks: 1 })).toBe('unknown');
    expect(dotOf({ state: 'brand-new', checks: 1 })).toBe('unknown');
    expect(dotOf(null)).toBe('unknown');
  });

  it('rights: deny by default; changing needs every environment of the service in scope', () => {
    const m = (role: string | null, unrestrictedScope: boolean, ids: string[] = []) => ({ role, unrestrictedScope, environments: ids.map((id) => ({ id })) });
    expect(canCreate(m('engineer', true))).toBe(true);
    expect(canCreate(m('viewer', true))).toBe(false);
    expect(canCreate(m('root', true))).toBe(false);
    expect(canCreate(m(null, true))).toBe(false);
    expect(canCreate(null)).toBe(false);
    const two = { envs: [{ env_id: 'e-prod', base_url: null, enabled: true }, { env_id: 'e-stage', base_url: null, enabled: true }] };
    expect(canChange(m('admin', false, ['e-prod']), two)).toBe(false);
    expect(canChange(m('admin', false, ['e-prod', 'e-stage']), two)).toBe(true);
    expect(canChange(m('admin', true), two)).toBe(true);
    expect(canChange(m('viewer', true), two)).toBe(false);
    // a limited member needs a service that lives somewhere, whatever the role
    expect(canChange(m('owner', false, ['e-prod']), { envs: [] })).toBe(false);
  });

  it('probePlan: ports of the scheme and of the type; invalid for what the contract refuses', () => {
    const cloud = (host: string, port: number) => ({ kind: 'cloud', target: { host, port } });
    expect(probePlan('http', 'https://a.example/x')).toEqual(cloud('a.example', 443));
    expect(probePlan('http', 'https://a.example:8443/p')).toEqual(cloud('a.example', 8443));
    expect(probePlan('postgres', 'pg.example')).toEqual(cloud('pg.example', 5432));
    expect(probePlan('redis', 'r.example:6380')).toEqual(cloud('r.example', 6380));
    expect(probeTarget('http', 'https://a.example')).toEqual({ host: 'a.example', port: 443 });
    for (const bad of ['https://u:p@a.example', 'ftp://a.example', 'a.example:99999', '   ', '']) expect(probePlan('http', bad)).toEqual({ kind: 'invalid' });
  });

  it('probePlan: IP literals, http, hosts with _, localhost and private suffixes are internal (agent only)', () => {
    const internal = { kind: 'internal' };
    for (const a of ['http://localhost', '10.0.0.5', '10.0.0.5:5432', 'https://192.168.1.1', '[::1]', '[::1]:6380', '::1', '2001:db8::1', 'localhost', 'localhost:3000', 'a_b.example', 'db.internal', 'printer.local', 'x.localhost', 'redis']) {
      expect(probePlan('redis', a), a).toEqual(internal);
      expect(probeTarget('redis', a), a).toBeNull();
    }
  });

  it('probePlan: a public http:// address is agent-only, not internal', () => {
    expect(probePlan('http', 'http://a.example')).toEqual({ kind: 'agentOnly' });
    expect(probeTarget('http', 'http://a.example')).toBeNull();
  });

  it('certificates: core decides; the threshold is strict "less than", expired is critical', () => {
    const now = Date.parse('2026-12-03T00:00:00Z');
    const at = (days: number) => evaluateSsl(now + days * 86_400_000, now, { warning: 14, critical: 3 });
    expect(at(75).level).toBe('ok');
    expect(at(14).level).toBe('ok');
    expect(at(13).level).toBe('warning');
    expect(at(3).level).toBe('warning');
    expect(at(2).level).toBe('critical');
    expect(at(-1).level).toBe('critical');
    expect(sslDaysLeft(now + 7 * 86_400_000, now)).toBe(7);
  });

  it('checks without environments are "not running" but listed; other environments are not shown here', () => {
    expect(belongsTo({ envIds: null }, ENV)).toBe(true);
    expect(belongsTo({ envIds: [] }, ENV)).toBe(true);
    expect(belongsTo({ envIds: [ENV] }, ENV)).toBe(true);
    expect(belongsTo({ envIds: ['other'] }, ENV)).toBe(false);
  });

  it('heat cells: padded to Monday, a missing date is "none", the weekday of every cell is its row', () => {
    const cells = heatCells([{ date: '2026-09-04', state: 'up' }, { date: '2026-09-07', state: 'down' }]);
    expect(cells.slice(0, 4).every((c) => c.date === null)).toBe(true);
    expect(cells.map((c) => c.date).slice(4)).toEqual(['2026-09-04', '2026-09-05', '2026-09-06', '2026-09-07']);
    expect(cells[5]?.state).toBe('none');
    expect(cells.length % 7).toBe(1);
    expect(heatCells([])).toEqual([]);
  });

  it('heat cells: only the 90 calendar days before the last date, scattered old dates do not stretch the span', () => {
    const cells = heatCells([{ date: '2020-01-01', state: 'down' }, { date: '2026-05-01', state: 'down' }, { date: '2026-09-04', state: 'up' }, { date: '2026-12-02', state: 'down' }]);
    const dated = cells.filter((c) => c.date !== null);
    expect(dated).toHaveLength(90);
    expect(dated[0]?.date).toBe('2026-09-04');
    expect(dated[89]?.date).toBe('2026-12-02');
    expect(cells.some((c) => c.date === '2026-05-01')).toBe(false);
    expect(dated.filter((c) => c.state === 'down')).toHaveLength(1);
  });

  it('names: the same-name rule is trimmed and case-insensitive', () => {
    expect(cleanName('  a   b ')).toBe('a b');
    expect(normalizeName(' Auth ')).toBe('auth');
    expect(nameProblem('', ROWS)).toBe('required');
    expect(nameProblem('x'.repeat(121), ROWS)).toBe('invalid');
    expect(nameProblem('AUTH', ROWS)).toBe('taken');
    expect(nameProblem('auth', ROWS, ROWS[0]?.id)).toBeNull();
  });

  it('server problems: the code decides; an unknown outcome is not a refusal', () => {
    expect(readServerProblem(new ApiError({ code: 'conflict', status: 409, message: '', field: 'name' }))).toEqual({ kind: 'conflict', field: 'name' });
    expect(readServerProblem(new ApiError({ code: 'conflict', status: 409, message: '' })).kind).toBe('other');
    expect(readServerProblem(new ApiError({ code: 'conflict', status: 409, message: '', field: 'key' })).kind).toBe('other');
    expect(readServerProblem(new ApiError({ code: 'idempotency_conflict', status: 409, message: '' })).kind).toBe('unknown');
    expect(readServerProblem(new ApiError({ code: 'idempotency_in_progress', status: 409, message: '' })).kind).toBe('unknown');
    expect(readServerProblem(new ApiError({ code: 'forbidden', status: 403, message: '' })).kind).toBe('forbidden');
    expect(readServerProblem(new ApiError({ code: 'internal', status: 502, message: '' })).kind).toBe('unknown');
    expect(readServerProblem(new ApiError({ code: 'internal', status: 408, message: '' })).kind).toBe('unknown');
    expect(readServerProblem(new ApiError({ code: 'invalid_response', status: 200, message: '', mayHaveBeenApplied: true })).kind).toBe('unknown');
    expect(readServerProblem(new Error('network')).kind).toBe('unknown');
    expect(readServerProblem(new ApiError({ code: 'validation_failed', status: 422, message: '' })).kind).toBe('other');
  });
});

describe('the HTTP source and its parsers', () => {
  const uid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const svc = (n: number, extra: Record<string, unknown> = {}) => ({
    id: uid(n),
    name: `svc-${n}`,
    type: 'http',
    owner_team: null,
    managed_by: null,
    envs: [{ env_id: uid(900), base_url: 'https://a.example', enabled: true }],
    deps: [],
    created_at: '2026-11-01T10:00:00.000Z',
    ...extra,
  });

  it('a page parses with the contract; a summary that is not whole is "no data"; an unknown state stays a string', () => {
    const { rows, next } = parseServiceRows({
      items: [svc(1, { summary: { state: 'ok', checks: 3 } }), svc(2, { summary: { state: 'ok', checks: -1 } }), svc(3, { summary: { state: 'brand-new', checks: 0 } }), svc(4, { type: 'quantum' })],
      next_cursor: 'c2',
    });
    expect(next).toBe('c2');
    expect(rows.map((r) => r.summary)).toEqual([{ state: 'ok', checks: 3 }, null, { state: 'brand-new', checks: 0 }, null]);
    expect(rows[3]?.type).toBe('quantum');
  });

  it('a row that does not match the contract is an error, never a half list', () => {
    expect(() => parseServiceRows({ items: [svc(1), { id: 'nope' }], next_cursor: null })).toThrow(TypeError);
    expect(() => parseServiceRows([])).toThrow(TypeError);
  });

  it('checks: http and ssl are read from the config; extensions that are not whole are ignored', () => {
    const base = { service_id: uid(1), severity: 'critical', created_at: '2026-11-01T10:00:00.000Z', updated_at: '2026-11-01T10:00:00.000Z', interval_s: 30, timeout_ms: 5000, run_from: ['fra'], env_ids: null, flap_n: 2, flap_m: 3, min_locations: 2 };
    const rows = parseCheckRows([
      { ...base, id: uid(10), kind: 'http', config: { method: 'GET', path: '/h', expect: { status: [200, 204], json_path: '$.ok', equals: true } }, stats: { p95_ms: 12.4, recent: ['up', 'down'] } },
      { ...base, id: uid(11), kind: 'ssl', config: { host: 'a.example', port: 443, warn_days: 14, crit_days: 3 }, cert: { issuer: 'X', expires_at: 'not a date' }, stats: { recent: ['maybe'] } },
    ]);
    expect(rows[0]?.http).toEqual({ method: 'GET', path: '/h', status: '200, 204', jsonPath: '$.ok', equals: 'true', maxMs: null });
    expect(rows[0]?.stats).toEqual({ p95Ms: 12.4, recent: ['up', 'down'] });
    expect(rows[1]?.ssl).toEqual({ host: 'a.example', port: 443, warnDays: 14, critDays: 3 });
    expect(rows[1]?.cert).toBeNull();
    expect(rows[1]?.stats).toBeNull();
    expect(() => parseCheckRows([{ id: 'x' }])).toThrow(TypeError);
  });

  it('history: only YYYY-MM-DD real dates, no repeats; more than 90 days keep the newest 90, sorted', () => {
    const day = (date: string) => ({ date, state: 'up', uptime: 100 });
    const many = Array.from({ length: 120 }, (_, i) => day(new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10)));
    const h = parseHistory({ uptime_90d: 99.9, days: [...many].reverse(), incidents: [] });
    expect(h.days).toHaveLength(90);
    expect((h.days[0]?.date ?? '') < (h.days[89]?.date ?? '')).toBe(true);
    for (const bad of ['x', '2026-13-01', '2026-02-30', '2026-1-1', '2026-01-01T00:00:00Z', '01/02/2026', ' 2026-01-01']) {
      expect(() => parseHistory({ uptime_90d: 1, days: [day(bad)], incidents: [] }), bad).toThrow(TypeError);
    }
    expect(() => parseHistory({ uptime_90d: 1, days: [day('2026-01-01'), day('2026-01-01')], incidents: [] })).toThrow(TypeError);
    expect(() => parseHistory({ uptime_90d: 1, days: [{ date: '2026-01-01', state: 'weird' }], incidents: [] })).toThrow(TypeError);
    expect(parseHistory({ uptime_90d: 120, days: [], incidents: [] }).uptime90d).toBeNull();
  });

  it('list follows the cursor, sends env and limit, and a repeating cursor is an error', async () => {
    const calls: Record<string, unknown>[] = [];
    const pages: Record<string, unknown> = { first: { items: [svc(1)], next_cursor: 'c2' }, c2: { items: [svc(2)], next_cursor: null } };
    const api = {
      request: (o: { query?: Record<string, unknown>; parse: (r: unknown) => unknown }) => {
        calls.push(o.query ?? {});
        const cursor = o.query?.['cursor'];
        return Promise.resolve(o.parse(pages[typeof cursor === 'string' ? cursor : 'first']));
      },
      newIdempotencyKey: () => 'k'.repeat(16),
    };
    const http = createHttpServicesSource(api as never);
    const rows = await http.list('e1', new AbortController().signal);
    expect(rows.map((r) => r.name)).toEqual(['svc-1', 'svc-2']);
    expect(calls).toEqual([{ limit: 200, cursor: undefined, env: 'e1' }, { limit: 200, cursor: 'c2', env: 'e1' }]);
    pages['c2'] = { items: [svc(3)], next_cursor: 'c2' };
    await expect(http.list(null, new AbortController().signal)).rejects.toThrow(TypeError);
  });

  it('probe sends the contract body to POST /checks/test with a fresh key', async () => {
    const seen: { path: string; method?: string; key?: string }[] = [];
    const api = {
      request: (o: { path: string; method?: string; idempotencyKey?: string; parse: (r: unknown) => unknown }) => {
        seen.push({ path: o.path, ...(o.method === undefined ? {} : { method: o.method }), ...(o.idempotencyKey === undefined ? {} : { key: o.idempotencyKey }) });
        return Promise.resolve(o.parse({ ok: true, status: null, latency_ms: 5, phases: { dns: null, tcp: 5, tls: null, ttfb: null }, body_preview: null, assertions: [] }));
      },
      newIdempotencyKey: () => 'fresh-key-0001',
    };
    const answer = await createHttpServicesSource(api as never).probe({ kind: 'tcp', config: { host: 'a.example', port: 443 }, env_id: 'e', run_from: 'fra' }, new AbortController().signal);
    expect(answer.ok).toBe(true);
    expect(seen).toEqual([{ path: '/checks/test', method: 'POST', key: 'fresh-key-0001' }]);
  });
});

describe('sources', () => {
  it('no raw control or invisible characters and no CR in the sources of the feature', () => {
    const dir = new URL('.', import.meta.url);
    const bad = new RegExp(['[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f-\\u009f', '\\u200b-\\u200f\\u202a-\\u202e\\u2060-\\u2064\\ufeff]'].join(''));
    for (const f of readdirSync(dir)) {
      if (!/\.(ts|tsx|css)$/.test(f)) continue;
      const text = readFileSync(new URL(f, dir), 'utf8');
      expect(bad.test(text), f).toBe(false);
      expect(text.includes('\r'), `${f} has CR`).toBe(false);
    }
  });
});
