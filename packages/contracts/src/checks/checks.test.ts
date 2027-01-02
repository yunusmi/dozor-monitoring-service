import { describe, expect, expectTypeOf, it } from 'vitest';
import type { z } from 'zod';
import { AgentCheck } from '../agent-protocol/index.ts';
import { CHECK_KINDS, isSensitiveHeaderName, SENSITIVE_HEADERS } from '../common/index.ts';
import { heartbeatPing } from '../heartbeat/index.ts';
import { CONFIGS, Check, CheckSpec, CreateCheckRequest, DEFAULT_MIN_LOCATIONS, HEARTBEAT_PING_PREFIX, HeartbeatUrlResponse, HttpPath, MAX_RUN_FROM, NotRunningResponse, RUN_NOW_OUTCOMES, RunNowResponse, TestCheckRequest, UpdateCheckRequest, checksGet, checksHeartbeatUrl, checksNotRunning, checksRunNow } from './index.ts';

const ID = '018f3b5e-7c1a-7b2c-8d3e-4f5a6b7c8d9e';
const common = { run_from: ['fra', 'hel'] };

const samples: Record<string, object> = {
  http: { method: 'GET', path: '/health', headers: [{ k: 'Authorization', secret: 'api-token', prefix: 'Bearer ' }], expect: { status: 200, json_path: '$.ok', equals: true, max_ms: 800 } },
  ssl: { host: 'padelapp.club' },
  dns: { name: 'padelapp.club', type: 'A', max_ms: 200 },
  tcp: { host: '10.0.0.5', port: 5432 },
  postgres: { host: 'db', port: 5432, db: 'app', user: 'dozor', password: { secret: 'pg-password' }, ssl: true, reject_unauthorized: true, ca: { secret: 'pg-ca' } },
  redis: { host: 'redis', port: 6379, username: 'dozor', password: { secret: 'redis-password' }, tls: false, reject_unauthorized: true, min_hit_rate: 80, max_mem_pct: 90 },
  rabbitmq: { mgmt_url: 'https://mq.example.com:15672', auth: { secret: 'mq-auth' }, reject_unauthorized: true, vhost: '/', queues: '*', max_ready: 1000, no_consumers_s: 120 },
  kafka: { brokers: ['k1:9092', 'k2:9092'], tls: true, min_brokers: 2, sasl: 'plain', auth: { secret: 'kafka-auth' }, groups: 'events-*', max_lag: 5000, crit_lag: 50000 },
  k8s: { api_url: 'https://kubernetes.example.com:6443', token: { secret: 'k8s-token' }, ca: { secret: 'k8s-ca' }, namespace: 'prod', selector: 'app=api', min_ready_pct: 80, max_restarts_10m: 3 },
  node: { url: 'http://10.0.0.7:9100/metrics', disk: [80, 95], mem: [85, 95], cpu: [90, 98] },
  heartbeat: { cron: '0 2 * * *', tz: 'Europe/Moscow', grace_min: 15 },
};
const sample = (kind: string): object => samples[kind] ?? {};
/** A check request of a kind: heartbeats have no locations, the others do. */
const request = (kind: string, config: object = sample(kind), extra: object = {}): object =>
  kind === 'heartbeat' ? { kind, config, ...extra } : { kind, config, ...common, ...extra };

describe('check config is a discriminated union over every kind of DATA_MODEL', () => {
  it('has a sample for each kind and no kind without a config schema', () => {
    expect(Object.keys(samples).sort()).toEqual([...CHECK_KINDS].sort());
    expect(Object.keys(CONFIGS).sort()).toEqual([...CHECK_KINDS].sort());
  });

  for (const kind of CHECK_KINDS) {
    it(`${kind}: accepts a valid config and creates with the DATA_MODEL defaults`, () => {
      const parsed = CreateCheckRequest.parse(request(kind));
      expect(parsed.kind).toBe(kind);
      expect(parsed.severity).toBe('critical');
      expect(parsed.env_ids).toBeNull();
      if (parsed.kind !== 'heartbeat') {
        expect(parsed.interval_s).toBe(30);
        expect(parsed.timeout_ms).toBe(5000);
        expect(parsed.flap_n).toBe(2);
        expect(parsed.flap_m).toBe(3);
        // Q-20 (T-423): 1, not the 2 of DATA_MODEL
        expect(parsed.min_locations).toBe(1);
      }
    });

    it(`${kind}: rejects an unknown key inside the config`, () => {
      expect(CreateCheckRequest.safeParse(request(kind, { ...sample(kind), surprise: 1 })).success).toBe(false);
    });

    it(`${kind}: rejects the config of another kind`, () => {
      const other = kind === 'http' ? 'tcp' : 'http';
      expect(CreateCheckRequest.safeParse(request(kind, sample(other))).success).toBe(false);
    });
  }

  it('rejects an unknown kind and a missing kind', () => {
    expect(CreateCheckRequest.safeParse({ kind: 'mysql', config: {}, ...common }).success).toBe(false);
    expect(CreateCheckRequest.safeParse({ config: sample('http'), ...common }).success).toBe(false);
    expect(CheckSpec.safeParse({ kind: 'tcp', config: sample('tcp') }).success).toBe(true);
  });

  it('DATA_MODEL defaults of every kind that has one, applied on the way in only', () => {
    const cfg = (kind: string, config: object): unknown => {
      const parsed = CreateCheckRequest.parse(request(kind, config));
      return parsed.config;
    };
    expect(cfg('ssl', { host: 'a.example' })).toEqual({ host: 'a.example', port: 443, warn_days: 14, crit_days: 3 });
    expect(cfg('rabbitmq', { mgmt_url: 'https://mq.example.com', auth: { secret: 'a' }, vhost: '/' })).toMatchObject({ queues: '*', max_ready: 1000, no_consumers_s: 120 });
    expect(cfg('kafka', { brokers: ['k:9092'], tls: false, min_brokers: 1, groups: 'g' })).toMatchObject({ max_lag: 5000 });
    expect(cfg('k8s', { api_url: 'https://k.example.com', token: { secret: 't' }, namespace: 'n', selector: 's', min_ready_pct: 50 })).toMatchObject({ max_restarts_10m: 3 });
    expect(cfg('redis', { host: 'r', port: 6379, tls: false })).toMatchObject({ reject_unauthorized: true });
    expect(cfg('rabbitmq', { mgmt_url: 'https://mq.example.com', auth: { secret: 'a' }, vhost: '/' })).toMatchObject({ reject_unauthorized: true });
    expect(cfg('node', { url: 'http://h:9100/metrics' })).toMatchObject({ disk: [80, 95], mem: [85, 95], cpu: [90, 98] });
    expect(cfg('heartbeat', { cron: '0 2 * * *', tz: 'UTC' })).toMatchObject({ grace_min: 15 });
    expect(cfg('dns', { name: 'a.example' })).toMatchObject({ type: 'A' });
    // a response is read as stored: a missing field is an error, never filled in
    const row = { id: ID, service_id: ID, kind: 'ssl', interval_s: 30, timeout_ms: 5000, severity: 'critical', run_from: ['fra'], env_ids: null, flap_n: 2, flap_m: 3, min_locations: 2, created_at: '2026-12-01T10:00:00Z', updated_at: '2026-12-01T10:00:00Z' };
    expect(Check.safeParse({ ...row, config: { host: 'a.example' } }).success).toBe(false);
    expect(Check.safeParse({ ...row, config: { host: 'a.example', port: 443, warn_days: 14, crit_days: 3 } }).success).toBe(true);
  });

  it('secrets are references only: a literal password is rejected, a value next to the reference too', () => {
    expect(CreateCheckRequest.safeParse(request('postgres', { ...sample('postgres'), password: 'hunter2' })).success).toBe(false);
    expect(CreateCheckRequest.safeParse(request('postgres', { ...sample('postgres'), password: { secret: 'pw', value: 'hunter2' } })).success).toBe(false);
  });

  describe('http headers have the shapes of DATA_MODEL: {k, v} or {k, secret}', () => {
    const base = sample('http');
    const mk = (headers: unknown[]): boolean => CreateCheckRequest.safeParse(request('http', { ...base, headers })).success;
    it('accepts a literal value and a secret with an optional prefix', () => {
      expect(mk([{ k: 'X-Env', v: 'prod' }])).toBe(true);
      expect(mk([{ k: 'Authorization', secret: 'api-token', prefix: 'Bearer ' }])).toBe(true);
      expect(mk([{ k: 'X-Key', secret: 'api-token' }])).toBe(true);
    });
    it('refuses a literal Authorization, Cookie, API-key header (a secret reference is the way)', () => {
      for (const k of ['Authorization', 'authorization', 'Proxy-Authorization', 'Cookie', 'X-Api-Key', 'X-Auth-Token']) {
        expect(mk([{ k, v: 'Bearer abc' }]), k).toBe(false);
      }
    });
    it('refuses CR, LF and NUL in a value or prefix, and a value together with a secret', () => {
      expect(mk([{ k: 'X-A', v: 'a\r\nHost: evil' }])).toBe(false);
      expect(mk([{ k: 'X-A', v: 'a\nb' }])).toBe(false);
      expect(mk([{ k: 'X-A', v: 'a\u0000b' }])).toBe(false);
      expect(mk([{ k: 'X-A', secret: 's', prefix: 'a\r\n' }])).toBe(false);
      expect(mk([{ k: 'X-A', v: 'x', secret: 's' }])).toBe(false);
      expect(mk([{ k: 'X-A' }])).toBe(false);
    });
    it('bounds the header list, the name and the value', () => {
      expect(mk([{ k: 'bad header', v: 'x' }])).toBe(false);
      expect(mk(Array.from({ length: 51 }, () => ({ k: 'X', v: 'y' })))).toBe(false);
      expect(mk([{ k: 'X', v: 'y'.repeat(4097) }])).toBe(false);
    });

    // T-435 (found during T-121): more credential headers take a secret reference where a check is written; a stored check that
    // has one as a literal keeps loading until it is changed.
    const LATER = ['PRIVATE-TOKEN', 'X-Vault-Token', 'Api-Key', 'apikey', 'X-Access-Token', 'X-Goog-Api-Key'];
    const SPELLED = ['private_token', 'X_VAULT_TOKEN', 'api_key', 'X_Api_Key', 'x-goog_api-key', 'X_AUTH_TOKEN'];
    const literal = (k: string) => ({ ...base, headers: [{ k, v: 'glpat-abc' }] });
    const reference = (k: string) => ({ ...base, headers: [{ k, secret: 'gl-token' }] });
    const secretIssue = (result: { success: boolean; error?: { issues: readonly { message: string }[] } }): boolean =>
      (result.error?.issues ?? []).some((issue) => issue.message === 'use a secret reference');

    it('the list and the name rule: any case, `-` and `_` alike, nothing wider than the listed names', () => {
      expect([...SENSITIVE_HEADERS]).toEqual(['authorization', 'cookie', 'x-api-key', 'x-auth-token', 'private-token', 'x-vault-token', 'api-key', 'apikey', 'x-access-token', 'x-goog-api-key']);
      for (const name of [...SENSITIVE_HEADERS, ...LATER, ...SPELLED]) expect(isSensitiveHeaderName(name), name).toBe(true);
      for (const name of ['X-Env', 'X-Key', 'X-Api', 'X-Token-Id', 'apikeys', 'X-Request-Id', 'Accept', 'X-Private', 'Token']) expect(isSensitiveHeaderName(name), name).toBe(false);
    });

    it('create, change and test run refuse a literal value of the later names (and their spellings), take a reference', () => {
      for (const k of [...LATER, ...SPELLED]) {
        expect(mk([{ k, v: 'glpat-abc' }]), k).toBe(false);
        expect(secretIssue(CreateCheckRequest.safeParse(request('http', literal(k)))), k).toBe(true);
        expect(secretIssue(UpdateCheckRequest.safeParse({ kind: 'http', config: literal(k) })), k).toBe(true);
        expect(secretIssue(TestCheckRequest.safeParse({ kind: 'http', config: literal(k), env_id: ID, run_from: 'fra' })), k).toBe(true);
        expect(secretIssue(CheckSpec.safeParse({ kind: 'http', config: literal(k) })), k).toBe(true);
        expect(mk([{ k, secret: 'gl-token' }]), k).toBe(true);
        expect(UpdateCheckRequest.safeParse({ kind: 'http', config: reference(k) }).success, k).toBe(true);
      }
      // a change without a config keeps the stored one as it is
      expect(UpdateCheckRequest.safeParse({ kind: 'http', interval_s: 60 }).success).toBe(true);
    });

    it('a stored check with a literal of the later names keeps loading: the worker (CONFIGS req), the read (Check), the agent sync', () => {
      for (const k of LATER) {
        expect(CONFIGS.http('req').safeParse(literal(k)).success, k).toBe(true);
        expect(CONFIGS.http('res').safeParse(literal(k)).success, k).toBe(true);
        expect(secretIssue(Check.safeParse({ kind: 'http', config: literal(k) })), k).toBe(false);
        expect(secretIssue(AgentCheck.safeParse({ kind: 'http', config: literal(k) })), k).toBe(false);
      }
      // the names refused before T-435 stay refused everywhere, as before
      for (const k of ['Authorization', 'cookie', 'X-Api-Key', 'x-auth-token']) {
        expect(CONFIGS.http('req').safeParse(literal(k)).success, k).toBe(false);
        expect(secretIssue(Check.safeParse({ kind: 'http', config: literal(k) })), k).toBe(true);
        expect(secretIssue(AgentCheck.safeParse({ kind: 'http', config: literal(k) })), k).toBe(true);
      }
    });
  });

  describe('http path follows validateHttpPath of @dozor/core/checks (cases copied from its tests)', () => {
    const mk = (path: string): boolean => HttpPath.safeParse(path).success;
    it('accepts the valid paths of core', () => {
      for (const p of ['/health', '/', '/a/b?x=1&y=2', '/a%2Fb', `/${'a'.repeat(2047)}`]) expect(mk(p), p).toBe(true);
    });
    it('also the `..` rule of joinEndpointUrl: a path that decodes to a dot segment or a backslash could never be joined', () => {
      // validateHttpPath accepts "/%5Cevil.test"; joinEndpointUrl refuses it (decoded: a backslash), so it is refused here
      for (const p of ['/..', '/a/..', '/a/../b', '/./a', '/%2e%2e/x', '/%2E/x', '/a/%252e%252e/b', '/%255C', '/%5Cevil.test', '/a%00b']) expect(mk(p), p).toBe(false);
      expect(mk('/a/b..c')).toBe(true);
      expect(mk('/a?x=../..')).toBe(true); // a query is not a path segment
    });
    it('refuses what core refuses', () => {
      const bad = ['health', '', 'https://evil.test/', '//evil.test', '/\\evil.com', '/a\\b', '/a\tb', '/a b', '/a\r\nHost: x', '/a\u0000b', '/a\u007fb', '/a\u0085b', '/a\u009fb', '/a b', '/a#frag', '//\\x', `/${'a'.repeat(2048)}`];
      for (const p of bad) expect(mk(p), JSON.stringify(p)).toBe(false);
    });
  });

  it('http expectation: status code, class or list; equals needs json_path', () => {
    const mk = (e: unknown): boolean => CreateCheckRequest.safeParse(request('http', { method: 'GET', path: '/', expect: e })).success;
    expect(mk({ status: 204 })).toBe(true);
    expect(mk({ status: '2xx' })).toBe(true);
    expect(mk({ status: [200, 301] })).toBe(true);
    expect(mk({ status: 99 })).toBe(false);
    expect(mk({ status: 600 })).toBe(false);
    expect(mk({ status: '6xx' })).toBe(false);
    expect(mk({ status: [] })).toBe(false);
    expect(mk({})).toBe(false);
    expect(mk({ status: 200, gte: 0 })).toBe(false);
    expect(mk({ status: 200, json_path: '$.n', equals: false, lte: 0 })).toBe(false);
    expect(mk({ status: 200, json_path: '$.n', gte: 2, lte: 1 })).toBe(false);
    expect(mk({ status: 200, json_path: '$.n', gte: 1, lte: 1 })).toBe(true);
    expect(mk({ status: 200, equals: 'ok' })).toBe(false);
    expect(mk({ status: 200, json_path: '$.s', equals: 'ok' })).toBe(true);
    expect(mk({ status: 200, max_ms: 0 })).toBe(false);
    expect(mk({ status: 200, max_ms: Number.NaN })).toBe(false);
  });

  it('ssl: critical never above warning', () => {
    const mk = (warn_days: number, crit_days: number): boolean => CreateCheckRequest.safeParse(request('ssl', { host: 'a.example', warn_days, crit_days })).success;
    expect(mk(14, 14)).toBe(true);
    expect(mk(14, 15)).toBe(false);
    expect(mk(14, -1)).toBe(false);
  });

  it('node: thresholds are pairs of percents, warning not above critical, cpu critical may be absent', () => {
    const mk = (disk: unknown, cpu: unknown = [90, 98]): boolean =>
      CreateCheckRequest.safeParse(request('node', { url: 'http://h:9100/metrics', disk, mem: [85, 95], cpu })).success;
    expect(mk([80, 95])).toBe(true);
    expect(mk([95, 80])).toBe(false);
    expect(mk([80, 101])).toBe(false);
    expect(mk([80])).toBe(false);
    expect(mk([80, 95], [90, null])).toBe(true);
    expect(mk([80, 95], [99, 90])).toBe(false);
  });

  describe('hosts, urls and connection strings', () => {
    const tcp = (host: string): boolean => CreateCheckRequest.safeParse(request('tcp', { host, port: 80 })).success;
    it('host names: DNS names, IPv4, IPv6; no scheme, path, port, space or userinfo', () => {
      for (const h of ['db', 'db.internal', 'a-b.example.com', '10.0.0.5', '::1', 'fe80::1', 'EXAMPLE.com']) expect(tcp(h), h).toBe(true);
      for (const h of ['http://db', 'db/x', 'db:5432', 'a b', 'user@db', '', 'a..b', '-a.com', 'a'.repeat(64) + '.com', '999.1.1.1.1', 'a\u0000b']) expect(tcp(h), JSON.stringify(h)).toBe(false);
    });
    it('urls with userinfo are refused everywhere a url is taken', () => {
      const rabbit = (mgmt_url: string): boolean => CreateCheckRequest.safeParse(request('rabbitmq', { ...sample('rabbitmq'), mgmt_url })).success;
      expect(rabbit('https://mq.example.com:15672')).toBe(true);
      expect(rabbit('https://guest:guest@mq.example.com')).toBe(false);
      expect(rabbit('https://guest@mq.example.com')).toBe(false);
      expect(rabbit('ftp://mq.example.com')).toBe(false);
      const node = (url: string): boolean => CreateCheckRequest.safeParse(request('node', { ...sample('node'), url })).success;
      expect(node('http://u:p@10.0.0.7:9100/metrics')).toBe(false);
    });
    it('a url is validated and returned as sent, not rewritten', () => {
      const url = 'https://MQ.example.com:15672/a/../b?x=1#f';
      const parsed = CreateCheckRequest.parse(request('node', { ...sample('node'), url }));
      expect(parsed.kind === 'node' ? parsed.config.url : null).toBe(url);
    });
    it('kafka brokers are host:port, no scheme and no credentials', () => {
      const mk = (brokers: string[]): boolean => CreateCheckRequest.safeParse(request('kafka', { ...sample('kafka'), brokers })).success;
      expect(mk(['k1:9092', '[::1]:9092'])).toBe(true);
      for (const b of ['k1', 'k1:0', 'k1:70000', 'kafka://k1:9092', 'u:p@k1:9092', 'k1:90a2', ':9092']) expect(mk([b]), b).toBe(false);
      expect(mk([])).toBe(false);
      expect(mk(Array.from({ length: 51 }, () => 'k:9092'))).toBe(false);
    });
    it('kafka: sasl and lag are bounded', () => {
      const mk = (c: object): boolean => CreateCheckRequest.safeParse(request('kafka', { ...sample('kafka'), ...c })).success;
      expect(mk({ sasl: 'ntlm' })).toBe(false);
      expect(mk({ max_lag: -1 })).toBe(false);
    });
  });

  describe('heartbeat', () => {
    const mk = (c: object, extra: object = {}): boolean => CreateCheckRequest.safeParse(request('heartbeat', { ...sample('heartbeat'), ...c }, extra)).success;
    it('the token is never accepted in a request (it is issued by the server)', () => {
      expect(mk({})).toBe(true);
      expect(mk({ token: 'abc_DEF-123' })).toBe(false);
      expect(UpdateCheckRequest.safeParse({ kind: 'heartbeat', config: { ...sample('heartbeat'), token: 'abc' } }).success).toBe(false);
    });
    it('a read of the check never carries the token (T-209): the schema has no such field, a stray one is dropped', () => {
      const base = { id: ID, service_id: ID, kind: 'heartbeat', severity: 'critical', env_ids: null, created_at: '2026-12-01T10:00:00Z', updated_at: '2026-12-01T10:00:00Z' };
      expect(Check.safeParse({ ...base, config: sample('heartbeat') }).success).toBe(true);
      const stray = Check.parse({ ...base, config: { ...sample('heartbeat'), token: 'abc_DEF-123' } });
      expect(stray.config).not.toHaveProperty('token');
      expect(Object.keys(CONFIGS.heartbeat('res').shape).sort()).toEqual(['cron', 'grace_min', 'tz']);
      expectTypeOf<Extract<z.output<typeof Check>, { kind: 'heartbeat' }>['config']>().toEqualTypeOf<{ cron: string; tz: string; grace_min: number }>();
    });
    it('has no locations, interval or flapping window; cron, time zone and grace are bounded', () => {
      expect(mk({}, { run_from: ['fra'] })).toBe(false);
      expect(mk({}, { interval_s: 60 })).toBe(false);
      expect(mk({ grace_min: 1441 })).toBe(false);
      expect(mk({ cron: 'x'.repeat(101) })).toBe(false);
      expect(mk({ tz: 'Mars/Base' })).toBe(false);
      expect(mk({ tz: 'UTC' })).toBe(true);
    });
  });

  it('check settings: interval 30 s to a day, flapping n <= m, bounded and unique run_from', () => {
    const mk = (extra: object, runFrom: unknown = ['fra']): boolean => CreateCheckRequest.safeParse({ kind: 'tcp', config: sample('tcp'), run_from: runFrom, ...extra }).success;
    expect(mk({ interval_s: 30 })).toBe(true);
    expect(mk({ interval_s: 29 })).toBe(false);
    expect(mk({ interval_s: 86_400 })).toBe(true);
    expect(mk({ interval_s: 86_401 })).toBe(false);
    expect(mk({ flap_n: 3, flap_m: 3 })).toBe(true);
    expect(mk({ flap_n: 4, flap_m: 3 })).toBe(false);
    expect(mk({ flap_n: 4 })).toBe(false); // the default flap_m is 3
    expect(mk({ timeout_ms: 0 })).toBe(false);
    expect(mk({}, [])).toBe(false);
    expect(mk({}, ['fra', 'fra'])).toBe(false);
    expect(mk({}, Array.from({ length: 21 }, (_, i) => `agent:018f3b5e-7c1a-7b2c-8d3e-4f5a6b7c8d${String(10 + i)}`))).toBe(false);
    expect(mk({ severity: 'info' })).toBe(false);
    expect(mk({ unknown_field: 1 })).toBe(false);
  });
});

describe('update does not apply defaults', () => {
  it('a partial update stays partial', () => {
    expect(UpdateCheckRequest.parse({ kind: 'http', interval_s: 60 })).toEqual({ kind: 'http', interval_s: 60 });
    expect(UpdateCheckRequest.parse({ kind: 'ssl' })).toEqual({ kind: 'ssl' });
    expect(UpdateCheckRequest.parse({ kind: 'ssl', config: { host: 'a.example' } })).toEqual({ kind: 'ssl', config: { host: 'a.example', port: 443, warn_days: 14, crit_days: 3 } });
  });
  it('still validates what is sent, and needs the kind', () => {
    expect(UpdateCheckRequest.safeParse({ interval_s: 60 }).success).toBe(false);
    expect(UpdateCheckRequest.safeParse({ kind: 'http', interval_s: 5 }).success).toBe(false);
    expect(UpdateCheckRequest.safeParse({ kind: 'http', config: sample('tcp') }).success).toBe(false);
    expect(UpdateCheckRequest.safeParse({ kind: 'tcp', config: sample('tcp') }).success).toBe(true);
    expect(UpdateCheckRequest.safeParse({ kind: 'tcp', flap_n: 5, flap_m: 2 }).success).toBe(false);
  });
});

describe('types: config is exact on create and read, and optional (never `| undefined` on create) on update', () => {
  it('create and stored checks always have a config', () => {
    type Created = z.output<typeof CreateCheckRequest>;
    type Stored = z.output<typeof Check>;
    expectTypeOf<Created['config']>().not.toBeUndefined();
    expectTypeOf<Stored['config']>().not.toBeUndefined();
    expectTypeOf<undefined>().not.toExtend<Created['config']>();
    expectTypeOf<undefined>().not.toExtend<Stored['config']>();
  });
  it('an update may omit it', () => {
    type Updated = z.output<typeof UpdateCheckRequest>;
    expectTypeOf<Updated>().toHaveProperty('kind');
    expectTypeOf<{ kind: 'http' }>().toExtend<Updated>();
  });
  it('narrowing on kind gives the config of that kind', () => {
    type Stored = z.output<typeof Check>;
    type Ssl = Extract<Stored, { kind: 'ssl' }>;
    expectTypeOf<Ssl['config']['host']>().toBeString();
    expectTypeOf<Ssl['config']>().not.toHaveProperty('brokers');
  });
});

describe('test run', () => {
  it('needs the environment and one place to run from; a heartbeat cannot be test-run from a location', () => {
    const body = { kind: 'tcp', config: sample('tcp'), env_id: ID, run_from: 'fra' };
    expect(TestCheckRequest.safeParse(body).success).toBe(true);
    expect(TestCheckRequest.safeParse({ ...body, run_from: ['fra'] }).success).toBe(false);
    expect(TestCheckRequest.safeParse({ ...body, env_id: undefined }).success).toBe(false);
    expect(TestCheckRequest.safeParse({ kind: 'heartbeat', config: sample('heartbeat'), env_id: ID, run_from: 'fra' }).success).toBe(false);
  });
});

describe('stored check (response)', () => {
  const stored = {
    id: ID, service_id: ID, kind: 'tcp', config: sample('tcp'), interval_s: 30, timeout_ms: 5000, severity: 'critical',
    run_from: ['fra'], env_ids: null, flap_n: 2, flap_m: 3, min_locations: 2,
    created_at: '2026-12-01T10:00:00Z', updated_at: '2026-12-01T10:00:00Z',
  };
  it('parses, and tolerates fields a newer server adds (also inside the config)', () => {
    expect(Check.safeParse(stored).success).toBe(true);
    expect(Check.safeParse({ ...stored, name: 'new', config: { ...sample('tcp'), extra: 1 } }).success).toBe(true);
  });
  it('still fails on a broken known field', () => {
    expect(Check.safeParse({ ...stored, kind: 'ftp' }).success).toBe(false);
    expect(Check.safeParse({ ...stored, created_at: '2026-12-01' }).success).toBe(false);
  });
});

describe('min_locations (Q-20, T-423)', () => {
  const create = (extra: object): ReturnType<typeof CreateCheckRequest.safeParse> => CreateCheckRequest.safeParse(request('tcp', sample('tcp'), extra));
  const minOf = (extra: object): unknown => {
    const parsed = create(extra);
    return parsed.success && parsed.data.kind !== 'heartbeat' ? parsed.data.min_locations : 'refused';
  };

  it('a new check without it gets DEFAULT_MIN_LOCATIONS = 1, whatever the number of locations', () => {
    expect(DEFAULT_MIN_LOCATIONS).toBe(1);
    expect(minOf({ run_from: ['fra'] })).toBe(1);
    expect(minOf({ run_from: ['fra', 'hel', 'msk'] })).toBe(1);
  });

  it('a value that is sent is kept as sent (never replaced by the default), within 1..10 whole numbers', () => {
    expect(minOf({ min_locations: 2 })).toBe(2);
    expect(minOf({ min_locations: 1 })).toBe(1);
    expect(minOf({ min_locations: 10 })).toBe(10);
    for (const bad of [0, -1, 11, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '2', null, true]) {
      expect(minOf({ min_locations: bad }), String(bad)).toBe('refused');
    }
  });

  it('a change has no default: an omitted min_locations stays as stored, a sent one is kept', () => {
    const patch = (extra: object): unknown => {
      const parsed = UpdateCheckRequest.safeParse({ kind: 'tcp', ...extra });
      return parsed.success && parsed.data.kind !== 'heartbeat' ? parsed.data.min_locations : 'refused';
    };
    expect(patch({ run_from: ['fra'] })).toBeUndefined();
    expect(patch({ min_locations: 3 })).toBe(3);
    expect(patch({ min_locations: 0 })).toBe('refused');
  });

  it('a stored check is read with the min_locations it was saved with (an old default 2 stays 2)', () => {
    const row = {
      id: ID, service_id: ID, kind: 'tcp', config: sample('tcp'), interval_s: 30, timeout_ms: 5000, severity: 'critical',
      run_from: ['fra'], env_ids: null, flap_n: 2, flap_m: 3, min_locations: 2,
      created_at: '2026-12-01T10:00:00Z', updated_at: '2026-12-01T10:00:00Z',
    };
    const parsed = Check.safeParse(row);
    expect(parsed.success && parsed.data.kind !== 'heartbeat' ? parsed.data.min_locations : null).toBe(2);
    // a response is never filled in: a stored row without it is broken, not "1"
    const without = Object.fromEntries(Object.entries(row).filter(([key]) => key !== 'min_locations'));
    expect(Check.safeParse(without).success).toBe(false);
  });
});

describe('test run with a service and a timeout (additive)', () => {
  const body = { kind: 'http', config: sample('http'), env_id: ID, run_from: 'fra' };
  it('keeps a body without service_id and timeout_ms valid', () => {
    expect(TestCheckRequest.safeParse(body).success).toBe(true);
  });
  it('takes service_id and timeout_ms, for a heartbeat only the service', () => {
    expect(TestCheckRequest.parse({ ...body, service_id: ID, timeout_ms: 3000 })).toMatchObject({ service_id: ID, timeout_ms: 3000 });
    expect(TestCheckRequest.safeParse({ ...body, service_id: 'x' }).success).toBe(false);
    expect(TestCheckRequest.safeParse({ ...body, timeout_ms: 0 }).success).toBe(false);
    expect(TestCheckRequest.safeParse({ ...body, timeout_ms: 600_001 }).success).toBe(false);
    expect(TestCheckRequest.safeParse({ kind: 'heartbeat', config: sample('heartbeat'), env_id: ID, service_id: ID }).success).toBe(true);
  });
  it('does not default the timeout (the server says 5000 ms)', () => {
    expect(TestCheckRequest.parse(body)).not.toHaveProperty('timeout_ms');
  });
});

describe('one check and the checks that run nowhere', () => {
  it('GET /checks/{id} answers a stored check; not-running is a distinct path', () => {
    expect(checksGet.path).toBe('/api/v1/checks/{id}');
    expect(checksGet.response).toBe(Check);
    expect(checksNotRunning.path).toBe('/api/v1/checks/not-running');
    expect(checksNotRunning.minRole).toBe('viewer');
  });
  const item = { id: ID, kind: 'http', name: 'GET /health', service_id: ID, service_name: 'api', reason: 'no_environments' };
  it('parses {items, truncated} and refuses an unknown reason', () => {
    expect(NotRunningResponse.safeParse({ items: [item], truncated: false }).success).toBe(true);
    expect(NotRunningResponse.safeParse({ items: [{ ...item, reason: 'paused' }], truncated: false }).success).toBe(false);
    expect(NotRunningResponse.safeParse({ items: [] }).success).toBe(false);
  });
});

describe('POST /checks/{id}/run (T-253)', () => {
  it('people only, engineer, checks.manage, 202, no body, audited, Idempotency-Key with a stored answer', () => {
    expect(checksRunNow.auth.map((a) => a.kind)).toEqual(['session', 'bearer']);
    expect([checksRunNow.minRole, checksRunNow.action, checksRunNow.status, checksRunNow.audited, checksRunNow.idempotent, checksRunNow.storeResponse]).toEqual(['engineer', 'checks.manage', 202, true, true, true]);
    expect(checksRunNow.body.safeParse(undefined).success).toBe(true);
    expect(checksRunNow.body.safeParse({ env_id: ID }).success).toBe(false);
  });
  it('the answer: one entry per agent location, every outcome of the server; anything else refused', () => {
    for (const outcome of RUN_NOW_OUTCOMES) expect(RunNowResponse.safeParse({ runs: [{ agent_id: ID, outcome }] }).success).toBe(true);
    expect(RunNowResponse.safeParse({ runs: [{ agent_id: ID, outcome: 'queued' }] }).success).toBe(false);
    expect(RunNowResponse.safeParse({ runs: [{ agent_id: 'x', outcome: 'sent' }] }).success).toBe(false);
    expect(RunNowResponse.safeParse({ runs: Array.from({ length: MAX_RUN_FROM + 1 }, () => ({ agent_id: ID, outcome: 'sent' })) }).success).toBe(false);
  });
});

describe('GET /checks/{id}/heartbeat-url (T-209)', () => {
  const token = 'dz_hb_abc_DEF-123';
  it('people only, engineer, checks.manage, a GET that is audited, no Idempotency-Key and nothing stored', () => {
    expect(checksHeartbeatUrl.auth.map((a) => a.kind)).toEqual(['session', 'bearer']);
    expect([checksHeartbeatUrl.method, checksHeartbeatUrl.path, checksHeartbeatUrl.status]).toEqual(['GET', '/api/v1/checks/{id}/heartbeat-url', 200]);
    expect([checksHeartbeatUrl.minRole, checksHeartbeatUrl.action, checksHeartbeatUrl.audited, checksHeartbeatUrl.idempotent, checksHeartbeatUrl.storeResponse]).toEqual(['engineer', 'checks.manage', true, false, false]);
    expect(checksHeartbeatUrl.params.safeParse({ id: ID }).success).toBe(true);
    expect(checksHeartbeatUrl.params.safeParse({ id: 'x' }).success).toBe(false);
  });
  it('the path is the ping path of heartbeat.ping with the token', () => {
    expect(`${HEARTBEAT_PING_PREFIX}{token}`).toBe(heartbeatPing.path);
    expect(HeartbeatUrlResponse.safeParse({ token, path: `${HEARTBEAT_PING_PREFIX}${token}` }).success).toBe(true);
  });
  it('refuses a path of another token, another prefix, a malformed token or a missing field', () => {
    for (const bad of [
      { token, path: `${HEARTBEAT_PING_PREFIX}dz_hb_other` },
      { token, path: `/hb/${token}` },
      { token, path: `${HEARTBEAT_PING_PREFIX}${token}/start` },
      { token: 'a b', path: `${HEARTBEAT_PING_PREFIX}a b` },
      { token: '', path: HEARTBEAT_PING_PREFIX },
      { token: 'x'.repeat(129), path: `${HEARTBEAT_PING_PREFIX}${'x'.repeat(129)}` },
      { token },
      { path: `${HEARTBEAT_PING_PREFIX}${token}` },
    ]) {
      expect(HeartbeatUrlResponse.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
});
