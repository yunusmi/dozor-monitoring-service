// The parsers of every source: what is found, what is planned, what is skipped and why; malformed, huge and edge exports.
import { CreateCheckRequest } from '@dozor/contracts/checks';
import { describe, expect, it } from 'vitest';
import { FormatError } from './json.ts';
import { MAX_EXPRESSION_CHARS, MAX_OBJECTS, MAX_PEOPLE, MAX_PLANNED, MAX_PLANNED_CHECKS, MAX_PROMQL_CHARS } from './limits.ts';
import { cleanName, type Discovery, intervalOf, timeoutOf } from './model.ts';
import { localParts } from './pagerduty.ts';
import { probesOf } from './promql.ts';
import { statusOf } from './kuma.ts';
import { discoverDocuments, discoverFile, plannedChecks, type Source } from './sources.ts';

const file = (source: Source, value: unknown) => discoverFile(source, JSON.stringify(value));
const problem = (source: Source, text: string): string => {
  try {
    discoverFile(source, text);
    return 'ok';
  } catch (error) {
    if (error instanceof FormatError) return error.problem;
    throw error;
  }
};

describe('names, intervals and time-outs', () => {
  it('cleans names: controls, broken surrogates, length, empty', () => {
    expect(cleanName('  a\u0000b\nc  ', 'x')).toBe('a b c');
    expect(cleanName('\uD800', 'fallback')).toBe('fallback');
    expect([...cleanName('я'.repeat(500), 'x')]).toHaveLength(120);
    expect(cleanName(`${'a'.repeat(119)}😀😀`, 'x')).toBe(`${'a'.repeat(119)}😀`);
    expect(cleanName(undefined, 'x')).toBe('x');
  });

  it('clamps intervals into 30 s..1 day and time-outs into the interval', () => {
    expect(intervalOf(20)).toBe(30);
    expect(intervalOf(30)).toBe(30);
    expect(intervalOf(90_000)).toBe(86_400);
    expect(intervalOf(Number.NaN)).toBe(60);
    expect(intervalOf(-5)).toBe(60);
    expect(intervalOf(undefined)).toBe(60);
    expect(timeoutOf(48, 60)).toBe(48_000);
    expect(timeoutOf(120, 60)).toBe(60_000);
    expect(timeoutOf(Number.POSITIVE_INFINITY, 60)).toBe(5_000);
    expect(timeoutOf(0, 60)).toBe(5_000);
  });
});

describe('Uptime Kuma', () => {
  const monitor = (extra: Record<string, unknown>) => ({ id: 1, name: 'API', type: 'http', url: 'https://api.example.com/health?x=1', method: 'GET', interval: 60, timeout: 48, active: true, accepted_statuscodes: ['200-299'], ...extra });

  it('an http monitor becomes a service with its origin and an HTTP check of path and query', () => {
    const d = file('uptime-kuma', { version: '1.23.0', monitorList: [monitor({})], notificationList: [{ name: 'tg', config: '{"telegramBotToken":"x"}' }] });
    expect(d.found).toEqual([{ kind: 'monitor', name: 'API' }, { kind: 'notification', name: 'tg' }]);
    expect(d.services).toHaveLength(1);
    const [service] = d.services;
    expect(service).toMatchObject({ name: 'API', type: 'http', baseUrl: 'https://api.example.com' });
    expect(service?.checks[0]?.body).toEqual({ kind: 'http', config: { method: 'GET', path: '/health?x=1', expect: { status: '2xx' } }, interval_s: 60, timeout_ms: 48_000, run_from: ['fra', 'hel'], min_locations: 1 });
    expect(d.skipped.map((s) => [s.kind, s.name])).toEqual([['notification', 'tg']]);
    expect(d.skipped[0]?.reason).toContain('credentials');
    // nothing of the notification config reaches the discovery
    expect(JSON.stringify(d)).not.toContain('telegramBotToken');
  });

  it('port and dns monitors become TCP and DNS checks', () => {
    const d = file('uptime-kuma', {
      monitorList: [
        { name: 'db', type: 'port', hostname: 'db.example.com', port: 5432, interval: 20, active: 1 },
        { name: 'dns', type: 'dns', hostname: 'example.com', dns_resolve_type: 'AAAA', dns_resolve_server: '1.1.1.1', active: true },
      ],
    });
    expect(d.services.map((s) => [s.name, s.type, s.baseUrl])).toEqual([['db', 'server', 'db.example.com:5432'], ['dns', 'server', null]]);
    expect(d.services[0]?.checks[0]?.body).toMatchObject({ kind: 'tcp', config: { host: 'db.example.com', port: 5432 }, interval_s: 30 });
    expect(d.services[1]?.checks[0]?.body).toMatchObject({ kind: 'dns', config: { name: 'example.com', type: 'AAAA' } });
  });

  it('skips with a reason: paused, inverted, TLS ignored, credentials, headers, keyword, push, ping, groups, databases, unknown types', () => {
    const d = file('uptime-kuma', {
      monitorList: [
        monitor({ name: 'paused', active: false }),
        monitor({ name: 'paused0', active: 0 }),
        monitor({ name: 'inverted', upsideDown: true }),
        monitor({ name: 'tls', ignoreTls: true }),
        monitor({ name: 'basic', basic_auth_user: 'u', basic_auth_pass: 'p' }),
        monitor({ name: 'userinfo', url: 'https://u:p@api.example.com/' }),
        monitor({ name: 'headers', headers: '{"Authorization":"Bearer abc"}' }),
        monitor({ name: 'nulls', headers: 'null', body: '', authMethod: null }),
        monitor({ name: 'kw', type: 'keyword', keyword: 'ok' }),
        { name: 'push', type: 'push', active: true },
        { name: 'ping', type: 'ping', hostname: 'x', active: true },
        { name: 'group', type: 'group', active: true },
        { name: 'pg', type: 'postgres', databaseConnectionString: 'postgres://u:secret@h/db', active: true },
        { name: 'odd', type: '<script>', active: true },
        monitor({ name: 'ftp', url: 'ftp://example.com/' }),
        monitor({ name: 'codes', accepted_statuscodes: ['200-299', '400-499'] }),
        monitor({ name: 'method', method: 'TRACE' }),
        'not a monitor',
      ],
    });
    const reasons = Object.fromEntries(d.skipped.map((s) => [s.name, s.reason]));
    expect(d.services.map((s) => s.name)).toEqual(['nulls']);
    expect(reasons['paused']).toContain('paused');
    expect(reasons['paused0']).toContain('paused');
    expect(reasons['inverted']).toContain('inverted');
    expect(reasons['tls']).toContain('TLS');
    expect(reasons['basic']).toContain('credentials');
    expect(reasons['userinfo']).toContain('credentials');
    expect(reasons['headers']).toContain('headers');
    expect(reasons['kw']).toContain('keyword');
    expect(reasons['push']).toContain('heartbeat');
    expect(reasons['ping']).toContain('ICMP');
    expect(reasons['group']).toContain('group');
    expect(reasons['pg']).toContain('credentials');
    expect(reasons['odd']).toBe('an unknown monitor type');
    expect(reasons['ftp']).toContain('URL');
    expect(reasons['codes']).toContain('status');
    expect(reasons['method']).toContain('method');
    expect(reasons['monitor 18']).toContain('readable');
    // no value of the export in any reason
    expect(JSON.stringify(d.skipped)).not.toMatch(/u:secret|Bearer abc|<script>/);
  });

  it('accepted status codes: a class, one code, a short list, refused when too many or malformed', () => {
    expect(statusOf(undefined)).toBe('2xx');
    expect(statusOf([])).toBe('2xx');
    expect(statusOf(['300-399'])).toBe('3xx');
    expect(statusOf(['200'])).toBe(200);
    expect(statusOf(['200', '201-202'])).toEqual([200, 201, 202]);
    expect(statusOf(['200-219'])).toHaveLength(20);
    expect(statusOf(['200-220'])).toBeNull();
    expect(statusOf(['200-209', '300-310'])).toBeNull();
    expect(statusOf(['abc'])).toBeNull();
    expect(statusOf([200])).toBeNull();
    expect(statusOf(['299-200'])).toBeNull();
    expect(statusOf(['600'])).toBeNull();
  });

  it('refuses another export, and too many objects as a whole', () => {
    expect(problem('uptime-kuma', '{"groups":[]}')).toBe('wrong_source');
    expect(problem('uptime-kuma', '[]')).toBe('wrong_source');
    expect(problem('uptime-kuma', JSON.stringify({ monitorList: Array.from({ length: MAX_OBJECTS }, () => ({ type: 'ping' })) }))).toBe('ok');
    expect(problem('uptime-kuma', JSON.stringify({ monitorList: Array.from({ length: MAX_OBJECTS + 1 }, () => ({ type: 'ping' })) }))).toBe('too_many_objects');
    // what would be CREATED is bounded on its own (one transaction of the request)
    const ports = (n: number) => JSON.stringify({ monitorList: Array.from({ length: n }, (_, i) => ({ name: `m${String(i)}`, type: 'port', hostname: 'h.example.com', port: 1, active: true })) });
    expect(problem('uptime-kuma', ports(MAX_PLANNED))).toBe('ok');
    expect(problem('uptime-kuma', ports(MAX_PLANNED + 1))).toBe('too_many_objects');
  });
});

describe('PromQL probes', () => {
  it('reads blackbox probes with an exact instance or target matcher only', () => {
    expect(probesOf('probe_success{job="bb", instance="https://api.example.com/health"} == 0')).toEqual([{ kind: 'http', origin: 'https://api.example.com', host: 'api.example.com', path: '/health' }]);
    expect(probesOf('probe_ssl_earliest_cert_expiry{target="shop.example.com:8443"} - time() < 86400 * 7')).toEqual([{ kind: 'ssl', host: 'shop.example.com', port: 8443 }]);
    expect(probesOf('probe_ssl_earliest_cert_expiry{instance="https://shop.example.com"}')).toEqual([{ kind: 'ssl', host: 'shop.example.com', port: 443 }]);
    expect(probesOf('probe_success{instance=~"https://.*"}')).toEqual([]);
    expect(probesOf('probe_success{instance!="https://x.example.com"}')).toEqual([]);
    expect(probesOf('rate(http_requests_total{status=~"5.."}[5m]) > 0.1')).toEqual([]);
    expect(probesOf('up{instance="https://x.example.com"} == 0')).toEqual([]);
    expect(probesOf('x'.repeat(10_001))).toBe('too_long');
  });

  it('runs in linear time on hostile expressions', () => {
    const start = Date.now();
    probesOf(`probe_success{${'a="'.repeat(3000)}`);
    probesOf(`${'probe_success{instance="'.repeat(400)}`);
    expect(Date.now() - start).toBeLessThan(1_000);
  });

  // Without the lookbehinds every position of a run of name characters starts a match that rescans the rest of the run (quadratic).
  it.each([
    ['a run of name characters', 'a'.repeat(10_000)],
    ['a brace with a run of name characters', `{${'a'.repeat(9_990)}}`],
    ['a selector with a run of name characters', `probe_success{${'a'.repeat(9_980)}}`],
    ['a selector with an unclosed brace', `probe_success{${'a'.repeat(9_980)}`],
    ['name characters around colons', 'a:'.repeat(5_000)],
    ['matchers without values', `probe_success{${'a='.repeat(4_990)}}`],
  ])('reads %s of the longest expression read within 200 ms', (_, expression) => {
    expect(expression.length).toBeLessThanOrEqual(MAX_EXPRESSION_CHARS);
    const start = performance.now();
    expect(probesOf(expression)).toEqual([]);
    expect(performance.now() - start).toBeLessThan(200);
  });

  it('refuses the export when its PromQL together is longer than MAX_PROMQL_CHARS', () => {
    const expr = `probe_success{instance="https://a.example.com/"} == 0 ${' '.repeat(MAX_EXPRESSION_CHARS - 60)}`;
    expect(expr.length).toBeLessThanOrEqual(MAX_EXPRESSION_CHARS);
    const rulesOf = (n: number) => ({ groups: [{ name: 'g', rules: Array.from({ length: n }, (_, i) => ({ alert: `r${String(i)}`, expr })) }] });
    const n = Math.floor(MAX_PROMQL_CHARS / expr.length);
    expect(discoverDocuments('prometheus', [rulesOf(n)]).services).toHaveLength(1);
    let refused: unknown = null;
    try {
      discoverDocuments('prometheus', [rulesOf(n + 1)]);
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(FormatError);
    expect(refused instanceof FormatError ? refused.problem : null).toBe('too_large');
  });
});

describe('quorum of imported checks (Q-20, T-428)', () => {
  // v1 has one probe location: a check that needs 2 failing cloud locations never confirms a failure.
  const bodies = (d: Discovery) => d.services.flatMap((s) => s.checks.map((c) => c.body));
  const all = [
    ...bodies(
      file('uptime-kuma', {
        monitorList: [
          { name: 'web', type: 'http', url: 'https://w.example.com/h', active: true },
          { name: 'db', type: 'port', hostname: 'db.example.com', port: 5432, active: true },
          { name: 'dns', type: 'dns', hostname: 'example.com', dns_resolve_type: 'A', active: true },
        ],
      }),
    ),
    ...bodies(
      discoverDocuments('prometheus', [
        { groups: [{ name: 'g', rules: [{ alert: 'Down', expr: 'probe_success{instance="https://a.example.com/x"} == 0' }, { alert: 'Cert', expr: 'probe_ssl_earliest_cert_expiry{instance="s.example.com:8443"} - time() < 86400' }] }] },
        { status: 'success', data: { activeTargets: [{ discoveredLabels: { __param_target: 'mq.example.com:5672', __param_module: 'tcp_connect' }, scrapeUrl: 'http://bb:9115/probe' }] } },
      ]),
    ),
    ...bodies(discoverDocuments('grafana', [[{ uid: 'd', title: 'Down', data: [{ refId: 'A', datasourceUid: 'p', model: { expr: 'probe_success{instance="https://g.example.com/"} == 0' } }] }]])),
  ];

  it('every source plans its checks from fra and hel, confirmed by one location', () => {
    expect(new Set(all.map((b) => b['kind']))).toEqual(new Set(['http', 'tcp', 'dns', 'ssl']));
    for (const body of all) {
      expect(body['run_from'], JSON.stringify(body)).toEqual(['fra', 'hel']);
      expect(body['min_locations'], JSON.stringify(body)).toBe(1);
    }
  });

  it('the checks contract keeps the 1 the import sends', () => {
    for (const body of all) {
      const parsed = CreateCheckRequest.safeParse(body);
      expect(parsed.success && parsed.data.kind !== 'heartbeat' ? parsed.data.min_locations : 'refused', JSON.stringify(body)).toBe(1);
    }
  });
});

describe('checks one import may create', () => {
  // One https origin with n paths: n HTTP checks and the SSL check the checks module adds.
  const paths = (n: number) => ({
    groups: [
      {
        name: 'g',
        rules: Array.from({ length: Math.ceil(n / 50) }, (_, r) => ({
          alert: `r${String(r)}`,
          expr: Array.from({ length: Math.min(50, n - r * 50) }, (_, i) => `probe_success{instance="https://a.example.com/p${String(r * 50 + i)}"}`).join(' or '),
        })),
      },
    ],
  });

  it('counts the planned checks and the SSL check of an https host', () => {
    const d = discoverDocuments('prometheus', [paths(3)]);
    expect(plannedChecks(d)).toBe(4);
    expect(plannedChecks(discoverDocuments('uptime-kuma', [{ monitorList: [{ name: 'p', type: 'port', hostname: 'h.example.com', port: 1, active: true }] }]))).toBe(1);
  });

  it('refuses an export that would create more than MAX_PLANNED_CHECKS checks, also with few services', () => {
    expect(plannedChecks(discoverDocuments('prometheus', [paths(MAX_PLANNED_CHECKS - 1)]))).toBe(MAX_PLANNED_CHECKS);
    expect(() => discoverDocuments('prometheus', [paths(MAX_PLANNED_CHECKS)])).toThrow(/more than 300 checks/);
    let refused: unknown = null;
    try {
      discoverDocuments('prometheus', [paths(MAX_PLANNED_CHECKS)]);
    } catch (error) {
      refused = error;
    }
    expect(refused instanceof FormatError ? refused.problem : null).toBe('too_many_objects');
  });
});

describe('Prometheus', () => {
  const rules = {
    groups: [
      {
        name: 'g',
        rules: [
          { alert: 'Service Down', expr: 'probe_success{instance="https://api.example.com/health"} == 0', for: '2m' },
          { alert: 'Slow', expr: 'probe_http_duration_seconds{instance="https://api.example.com/slow"} > 2' },
          { alert: 'SSL', expr: 'probe_ssl_earliest_cert_expiry{instance="https://api.example.com/health"} - time() < 7*86400' },
          { alert: 'Bookings/hour', expr: 'sum(rate(bookings_total[1h])) < 1' },
          { record: 'job:x:rate', expr: 'rate(x[5m])' },
        ],
      },
    ],
  };

  it('a rule file: probes of one origin become one service with a check per path; the SSL rule rides on its https check', () => {
    const d = file('prometheus', rules);
    expect(d.found.map((f) => f.name)).toEqual(['Service Down', 'Slow', 'SSL', 'Bookings/hour']);
    expect(d.services).toHaveLength(1);
    const [service] = d.services;
    expect(service).toMatchObject({ name: 'api.example.com', type: 'http', baseUrl: 'https://api.example.com' });
    expect(service?.checks.map((c) => (c.body['config'] as { path: string }).path)).toEqual(['/health', '/slow']);
    expect(service?.from.map((f) => f.name)).toEqual(['Service Down', 'Slow', 'SSL']);
    expect(d.skipped).toEqual([
      { kind: 'alert_rule', name: 'Bookings/hour', reason: 'custom PromQL: keep it in Prometheus' },
      { kind: 'recording_rule', name: '1 recording rules', reason: 'recording rules are not imported' },
    ]);
  });

  it('the API answers of rules and targets: blackbox targets (http and tcp) are planned, scrape targets summed up', () => {
    const d = discoverDocuments('prometheus', [
      { status: 'success', data: { groups: [{ name: 'g', rules: [{ type: 'alerting', name: 'Down', query: 'probe_success{instance="https://a.example.com/"} == 0' }, { type: 'recording', name: 'r', query: 'x' }] }] } },
      {
        status: 'success',
        data: {
          activeTargets: [
            { discoveredLabels: { __param_target: 'https://b.example.com/ping', __param_module: 'http_2xx' }, labels: { instance: 'https://b.example.com/ping' }, scrapeUrl: 'http://bb:9115/probe?module=http_2xx&target=x' },
            { discoveredLabels: { __param_target: 'mq.example.com:5672', __param_module: 'tcp_connect' }, scrapeUrl: 'http://bb:9115/probe' },
            { discoveredLabels: { __param_target: 'c.example.com', __param_module: 'icmp' }, scrapeUrl: 'http://bb:9115/probe' },
            { labels: { instance: 'node:9100' }, scrapeUrl: 'http://node:9100/metrics' },
            { labels: { instance: 'node2:9100' }, scrapeUrl: 'http://node2:9100/metrics' },
          ],
        },
      },
    ]);
    expect(d.services.map((s) => [s.name, s.baseUrl, s.checks.map((c) => c.body['kind'])])).toEqual([
      ['a.example.com', 'https://a.example.com', ['http']],
      ['b.example.com', 'https://b.example.com', ['http']],
      ['mq.example.com:5672', 'mq.example.com:5672', ['tcp']],
    ]);
    expect(d.skipped.map((s) => s.reason)).toEqual(['a blackbox probe of this module is not imported', 'recording rules are not imported', 'Dozor does not scrape metrics: these targets stay in Prometheus']);
    expect(d.skipped.at(-1)?.name).toBe('2 scrape targets');
  });

  it('YAML, another export and a malformed one are refused', () => {
    expect(problem('prometheus', 'groups:\n- name: x\n  rules: []')).toBe('yaml');
    expect(problem('prometheus', '{"monitorList":[]}')).toBe('wrong_source');
    expect(problem('prometheus', '{"groups":[{"rules":[{"alert":1,"expr":2}]}]}')).toBe('ok');
    expect(problem('prometheus', '{"groups":"x"}')).toBe('wrong_source');
  });
});

describe('Grafana', () => {
  const rule = (title: string, expr: string) => ({ uid: title, title, data: [{ refId: 'A', datasourceUid: 'prom', model: { expr } }, { refId: 'B', datasourceUid: '__expr__', model: { expression: 'A', type: 'threshold' } }] });

  it('the provisioning answer and the export file: probes planned, custom PromQL stays, contact points skipped', () => {
    const list = discoverDocuments('grafana', [[rule('Down', 'probe_success{instance="https://x.example.com/h"} == 0'), rule('Biz', 'sum(rate(bookings_total[1h]))')]]);
    expect(list.services.map((s) => s.name)).toEqual(['x.example.com']);
    expect(list.skipped).toEqual([{ kind: 'alert_rule', name: 'Biz', reason: 'custom PromQL: keep it in Grafana' }]);
    const exported = file('grafana', { apiVersion: 1, groups: [{ name: 'g', rules: [rule('Down', 'probe_success{instance="https://x.example.com/h"} == 0')] }], contactPoints: [{ name: 'oncall', receivers: [{ settings: { url: 'https://hooks/secret' } }] }] });
    expect(exported.found).toEqual([{ kind: 'alert_rule', name: 'Down' }, { kind: 'contact_point', name: 'oncall' }]);
    expect(JSON.stringify(exported)).not.toContain('hooks/secret');
  });

  it('a dashboard: panels inside rows are read, row panels themselves are not objects', () => {
    const d = file('grafana', { dashboard: { title: 'D', panels: [{ type: 'row', title: 'R', panels: [{ title: 'Up', targets: [{ expr: 'probe_success{instance="https://y.example.com/"}' }] }] }, { title: 'Text', type: 'text' }] } });
    expect(d.found).toEqual([{ kind: 'panel', name: 'Up' }, { kind: 'panel', name: 'Text' }]);
    expect(d.services.map((s) => s.name)).toEqual(['y.example.com']);
    expect(d.skipped[0]).toMatchObject({ name: 'Text', reason: 'custom PromQL: keep it in Grafana' });
  });

  it('refuses another export and too many objects', () => {
    expect(problem('grafana', '{"x":1}')).toBe('wrong_source');
    expect(problem('grafana', JSON.stringify(Array.from({ length: MAX_OBJECTS + 1 }, () => ({ title: 't' }))))).toBe('too_many_objects');
  });
});

describe('PagerDuty', () => {
  const layer = { start: '2030-01-07T09:00:00+01:00', rotation_virtual_start: '2030-01-07T09:00:00+01:00', rotation_turn_length_seconds: 604_800, users: [{ user: { id: 'U1' } }, { user: { id: 'U2' } }], restrictions: [] };
  const exportOf = (extra: Record<string, unknown> = {}) => ({
    users: [{ id: 'U1', email: 'Ann@Example.com' }, { id: 'U2', email: 'bob@example.com' }],
    services: [{ id: 'S1', name: 'Checkout', escalation_policy: { id: 'P1' } }],
    schedules: [{ id: 'SC1', name: 'Backend', time_zone: 'Europe/Berlin', schedule_layers: [layer] }],
    escalation_policies: [{ id: 'P1', name: 'Default', num_loops: 2, escalation_rules: [{ escalation_delay_in_minutes: 10, targets: [{ id: 'SC1', type: 'schedule_reference' }] }, { escalation_delay_in_minutes: 30, targets: [{ id: 'U2', type: 'user_reference' }] }], services: [] }],
    ...extra,
  });

  it('services, a one-layer schedule in its zone and a policy bound to the services that use it', () => {
    const d = file('pagerduty', exportOf());
    expect(d.found.map((f) => `${f.kind}:${f.name}`)).toEqual(['service:Checkout', 'schedule:Backend', 'escalation_policy:Default']);
    expect(d.services).toEqual([{ from: [{ kind: 'service', name: 'Checkout' }], name: 'Checkout', type: 'server', baseUrl: null, checks: [] }]);
    expect(d.schedules[0]).toMatchObject({ sourceId: 'SC1', timezone: 'Europe/Berlin', anchorDate: '2030-01-07', handoffDow: 1, handoffTime: '09:00', layer: { rotationDays: 7, memberEmails: ['ann@example.com', 'bob@example.com'] } });
    expect(d.policies[0]).toMatchObject({ name: 'Default', repeatTimes: 2, serviceNames: ['Checkout'], steps: [{ delayMin: 10, targets: [{ type: 'schedule', sourceId: 'SC1' }] }, { delayMin: 30, targets: [{ type: 'user', email: 'bob@example.com' }] }] });
  });

  it('skips schedules it cannot express and policies with unknown people or targets', () => {
    const d = file('pagerduty', {
      users: [{ id: 'U1', email: 'a@example.com' }],
      schedules: [
        { name: 'two', time_zone: 'UTC', schedule_layers: [layer, layer] },
        { name: 'hours', time_zone: 'UTC', schedule_layers: [{ ...layer, restrictions: [{ type: 'daily_restriction' }] }] },
        { name: 'halfday', time_zone: 'UTC', schedule_layers: [{ ...layer, rotation_turn_length_seconds: 43_200 }] },
        { name: 'zone', time_zone: 'Mars/Olympus', schedule_layers: [layer] },
        { name: 'nomail', time_zone: 'UTC', schedule_layers: [layer] },
        { name: 'ended', time_zone: 'UTC', schedule_layers: [{ ...layer, end: '2020-01-01T00:00:00Z' }] },
      ],
      escalation_policies: [
        { name: 'ghost', escalation_rules: [{ escalation_delay_in_minutes: 5, targets: [{ id: 'U9', type: 'user_reference' }] }] },
        { name: 'team', escalation_rules: [{ escalation_delay_in_minutes: 5, targets: [{ id: 'T1', type: 'team_reference' }] }] },
        { name: 'empty', escalation_rules: [] },
      ],
    });
    const reasons = Object.fromEntries(d.skipped.map((s) => [s.name, s.reason]));
    expect(d.schedules).toEqual([]);
    expect(d.policies).toEqual([]);
    expect(reasons['two']).toContain('one current layer');
    expect(reasons['hours']).toContain('restricted');
    expect(reasons['halfday']).toContain('whole number of days');
    expect(reasons['zone']).toContain('time zone');
    expect(reasons['nomail']).toContain('e-mail');
    expect(reasons['ended']).toContain('one current layer');
    expect(reasons['ghost']).toContain('e-mail');
    expect(reasons['team']).toContain('neither');
    expect(reasons['empty']).toContain('no rules');
  });

  it('local parts of an instant in a zone, also across a date line', () => {
    expect(localParts('2030-01-06T23:30:00Z', 'Asia/Tokyo')).toEqual({ date: '2030-01-07', dow: 1, time: '08:30' });
    expect(localParts('2030-01-06T23:30:00Z', 'UTC')).toEqual({ date: '2030-01-06', dow: 7, time: '23:30' });
    expect(localParts('not a date', 'UTC')).toBeNull();
    expect(localParts('2030-01-06T23:30:00Z', 'No/Zone')).toBeNull();
  });

  it('refuses an export that names more than MAX_PEOPLE people before any lookup', () => {
    const many = (n: number) => ({
      users: Array.from({ length: n }, (_, i) => ({ id: `U${String(i)}`, email: `p${String(i)}@example.com` })),
      schedules: [{ id: 'SC1', name: 'All', time_zone: 'UTC', schedule_layers: [{ ...layer, users: Array.from({ length: n }, (_, i) => ({ user: { id: `U${String(i)}` } })) }] }],
    });
    expect(problem('pagerduty', JSON.stringify(many(MAX_PEOPLE)))).toBe('ok');
    expect(problem('pagerduty', JSON.stringify(many(MAX_PEOPLE + 1)))).toBe('too_many_objects');
  });

  it('refuses another export', () => {
    expect(problem('pagerduty', '{"monitorList":[]}')).toBe('wrong_source');
    expect(problem('pagerduty', '[1]')).toBe('wrong_source');
  });
});
