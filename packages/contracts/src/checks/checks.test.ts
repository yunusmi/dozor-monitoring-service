import { describe, expect, it } from 'vitest';
import { CHECK_KINDS } from '../common/index.ts';
import { CONFIGS, Check, CheckSpec, CreateCheckRequest, TestCheckRequest, UpdateCheckRequest } from './index.ts';

const ID = '018f3b5e-7c1a-7b2c-8d3e-4f5a6b7c8d9e';
const common = { run_from: ['fra', 'hel'] };

const samples: Record<string, object> = {
  http: { method: 'GET', path: '/health', headers: [{ k: 'Authorization', v: { secret: 'api-token' } }], expect: { status: 200, json_path: '$.ok', equals: true, max_ms: 800 } },
  ssl: { host: 'padelapp.club' },
  dns: { name: 'padelapp.club', type: 'A', max_ms: 200 },
  tcp: { host: '10.0.0.5', port: 5432 },
  postgres: { host: 'db', port: 5432, db: 'app', user: 'dozor', password: { secret: 'pg-password' }, ssl: true, reject_unauthorized: true, ca: { secret: 'pg-ca' } },
  redis: { host: 'redis', port: 6379, password: { secret: 'redis-password' }, tls: false, min_hit_rate: 80, max_mem_pct: 90 },
  rabbitmq: { mgmt_url: 'https://mq.example.com:15672', auth: { secret: 'mq-auth' }, vhost: '/', queues: '*', max_ready: 1000, no_consumers_s: 120 },
  kafka: { brokers: ['k1:9092', 'k2:9092'], sasl: 'plain', auth: { secret: 'kafka-auth' }, groups: 'events-*', max_lag: 5000 },
  k8s: { namespace: 'prod', selector: 'app=api', max_restarts_10m: 3 },
  node: { url: 'http://10.0.0.7:9100/metrics', disk: [80, 95], mem: [85, 95], cpu: [90, 98] },
  heartbeat: { cron: '0 2 * * *', tz: 'Europe/Moscow', grace_min: 15 },
};
const sample = (kind: string): object => samples[kind] ?? {};

describe('check config is a discriminated union over every kind of DATA_MODEL', () => {
  it('has a sample for each kind and no kind without a config schema', () => {
    expect(Object.keys(samples).sort()).toEqual([...CHECK_KINDS].sort());
    expect(Object.keys(CONFIGS).sort()).toEqual([...CHECK_KINDS].sort());
  });

  for (const kind of CHECK_KINDS) {
    it(`${kind}: accepts a valid config and creates with the DATA_MODEL defaults`, () => {
      const parsed = CreateCheckRequest.parse({ kind, config: sample(kind), ...common });
      expect(parsed.kind).toBe(kind);
      expect(parsed.interval_s).toBe(30);
      expect(parsed.timeout_ms).toBe(5000);
      expect(parsed.severity).toBe('critical');
      expect(parsed.flap_n).toBe(2);
      expect(parsed.flap_m).toBe(3);
      expect(parsed.min_locations).toBe(2);
      expect(parsed.env_ids).toBeNull();
    });

    it(`${kind}: rejects an unknown key inside the config`, () => {
      const config = { ...sample(kind), surprise: 1 };
      expect(CreateCheckRequest.safeParse({ kind, config, ...common }).success).toBe(false);
    });

    it(`${kind}: rejects the config of another kind`, () => {
      const other = kind === 'http' ? 'tcp' : 'http';
      expect(CreateCheckRequest.safeParse({ kind, config: sample(other), ...common }).success).toBe(false);
    });
  }

  it('rejects an unknown kind and a missing kind', () => {
    expect(CreateCheckRequest.safeParse({ kind: 'mysql', config: {}, ...common }).success).toBe(false);
    expect(CreateCheckRequest.safeParse({ config: sample('http'), ...common }).success).toBe(false);
    expect(CheckSpec.safeParse({ kind: 'tcp', config: sample('tcp') }).success).toBe(true);
  });

  it('secrets are references only: a literal password is rejected, a value next to the reference too', () => {
    const literal = { ...sample('postgres'), password: 'hunter2' };
    expect(CreateCheckRequest.safeParse({ kind: 'postgres', config: literal, ...common }).success).toBe(false);
    const withValue = { ...sample('postgres'), password: { secret: 'pw', value: 'hunter2' } };
    expect(CreateCheckRequest.safeParse({ kind: 'postgres', config: withValue, ...common }).success).toBe(false);
  });

  it('an http header value is a literal or a reference, bounded', () => {
    const base = sample('http');
    const mk = (headers: unknown[]) => CreateCheckRequest.safeParse({ kind: 'http', config: { ...base, headers }, ...common }).success;
    expect(mk([{ k: 'X-Env', v: 'prod' }])).toBe(true);
    expect(mk([{ k: 'bad header', v: 'x' }])).toBe(false);
    expect(mk(Array.from({ length: 51 }, () => ({ k: 'X', v: 'y' })))).toBe(false);
    expect(mk([{ k: 'X', v: 'y'.repeat(4097) }])).toBe(false);
  });

  it('http path: one leading slash, no whitespace, bounded', () => {
    const mk = (path: string) => CreateCheckRequest.safeParse({ kind: 'http', config: { method: 'GET', path, expect: { status: 200 } }, ...common }).success;
    expect(mk('/')).toBe(true);
    expect(mk('health')).toBe(false);
    expect(mk('//evil.example')).toBe(false);
    expect(mk('/a b')).toBe(false);
    expect(mk('/a#frag')).toBe(false);
    expect(mk(`/${'a'.repeat(2047)}`)).toBe(true);
    expect(mk(`/${'a'.repeat(2048)}`)).toBe(false);
  });

  it('http expectation: status code, class or list; equals needs json_path', () => {
    const mk = (e: unknown) => CreateCheckRequest.safeParse({ kind: 'http', config: { method: 'GET', path: '/', expect: e }, ...common }).success;
    expect(mk({ status: 204 })).toBe(true);
    expect(mk({ status: '2xx' })).toBe(true);
    expect(mk({ status: [200, 301] })).toBe(true);
    expect(mk({ status: 99 })).toBe(false);
    expect(mk({ status: 600 })).toBe(false);
    expect(mk({ status: '6xx' })).toBe(false);
    expect(mk({ status: [] })).toBe(false);
    expect(mk({})).toBe(false);
    expect(mk({ status: 200, equals: 'ok' })).toBe(false);
    expect(mk({ status: 200, json_path: '$.s', equals: 'ok' })).toBe(true);
    expect(mk({ status: 200, max_ms: 0 })).toBe(false);
    expect(mk({ status: 200, max_ms: Number.NaN })).toBe(false);
  });

  it('ssl: defaults 443 / 14 / 3 and critical never above warning', () => {
    const parsed = CreateCheckRequest.parse({ kind: 'ssl', config: { host: 'a.example' }, ...common });
    expect(parsed.kind === 'ssl' ? parsed.config : null).toEqual({ host: 'a.example', port: 443, warn_days: 14, crit_days: 3 });
    const mk = (warn_days: number, crit_days: number) => CreateCheckRequest.safeParse({ kind: 'ssl', config: { host: 'a.example', warn_days, crit_days }, ...common }).success;
    expect(mk(14, 14)).toBe(true);
    expect(mk(14, 15)).toBe(false);
    expect(mk(14, -1)).toBe(false);
  });

  it('node: thresholds are pairs of percents, warning not above critical, cpu critical may be absent', () => {
    const mk = (disk: unknown, cpu: unknown = [90, 98]) =>
      CreateCheckRequest.safeParse({ kind: 'node', config: { url: 'http://h:9100/metrics', disk, mem: [85, 95], cpu }, ...common }).success;
    expect(mk([80, 95])).toBe(true);
    expect(mk([95, 80])).toBe(false);
    expect(mk([80, 101])).toBe(false);
    expect(mk([80])).toBe(false);
    expect(mk([80, 95], [90, null])).toBe(true);
  });

  it('kafka: brokers bounded, lag bounded', () => {
    const mk = (c: object) => CreateCheckRequest.safeParse({ kind: 'kafka', config: { ...sample('kafka'), ...c }, ...common }).success;
    expect(mk({})).toBe(true);
    expect(mk({ brokers: [] })).toBe(false);
    expect(mk({ brokers: Array.from({ length: 51 }, () => 'k:9092') })).toBe(false);
    expect(mk({ sasl: 'ntlm' })).toBe(false);
    expect(mk({ max_lag: -1 })).toBe(false);
  });

  it('heartbeat: token optional on write, cron and grace bounded', () => {
    const base = sample('heartbeat');
    const mk = (c: object) => CreateCheckRequest.safeParse({ kind: 'heartbeat', config: { ...base, ...c }, ...common }).success;
    expect(mk({})).toBe(true);
    expect(mk({ token: 'abc_DEF-123' })).toBe(true);
    expect(mk({ token: 'bad token!' })).toBe(false);
    expect(mk({ grace_min: 1441 })).toBe(false);
    expect(mk({ cron: 'x'.repeat(101) })).toBe(false);
  });

  it('check settings: interval 30 s to a day, flapping n <= m, bounded run_from', () => {
    const mk = (extra: object, runFrom: unknown = ['fra']) => CreateCheckRequest.safeParse({ kind: 'tcp', config: sample('tcp'), run_from: runFrom, ...extra }).success;
    expect(mk({ interval_s: 30 })).toBe(true);
    expect(mk({ interval_s: 29 })).toBe(false);
    expect(mk({ interval_s: 86_400 })).toBe(true);
    expect(mk({ interval_s: 86_401 })).toBe(false);
    expect(mk({ flap_n: 3, flap_m: 3 })).toBe(true);
    expect(mk({ flap_n: 4, flap_m: 3 })).toBe(false);
    expect(mk({ flap_n: 4 })).toBe(false); // the default flap_m is 3
    expect(mk({ timeout_ms: 0 })).toBe(false);
    expect(mk({}, [])).toBe(false);
    expect(mk({}, Array.from({ length: 21 }, () => 'fra'))).toBe(false);
    expect(mk({ severity: 'info' })).toBe(false);
    expect(mk({ unknown_field: 1 })).toBe(false);
  });
});

describe('update does not apply defaults', () => {
  it('a partial update stays partial', () => {
    expect(UpdateCheckRequest.parse({ kind: 'http', interval_s: 60 })).toEqual({ kind: 'http', interval_s: 60 });
    expect(UpdateCheckRequest.parse({ kind: 'ssl' })).toEqual({ kind: 'ssl' });
  });
  it('still validates what is sent, and needs the kind', () => {
    expect(UpdateCheckRequest.safeParse({ interval_s: 60 }).success).toBe(false);
    expect(UpdateCheckRequest.safeParse({ kind: 'http', interval_s: 5 }).success).toBe(false);
    expect(UpdateCheckRequest.safeParse({ kind: 'http', config: sample('tcp') }).success).toBe(false);
    expect(UpdateCheckRequest.safeParse({ kind: 'tcp', config: sample('tcp') }).success).toBe(true);
    expect(UpdateCheckRequest.safeParse({ kind: 'tcp', flap_n: 5, flap_m: 2 }).success).toBe(false);
  });
});

describe('test run', () => {
  it('needs the environment and one place to run from', () => {
    const body = { kind: 'tcp', config: sample('tcp'), env_id: ID, run_from: 'fra' };
    expect(TestCheckRequest.safeParse(body).success).toBe(true);
    expect(TestCheckRequest.safeParse({ ...body, run_from: ['fra'] }).success).toBe(false);
    expect(TestCheckRequest.safeParse({ ...body, env_id: undefined }).success).toBe(false);
  });
});

describe('stored check (response)', () => {
  const stored = {
    id: ID,
    service_id: ID,
    kind: 'tcp',
    config: sample('tcp'),
    interval_s: 30,
    timeout_ms: 5000,
    severity: 'critical',
    run_from: ['fra'],
    env_ids: null,
    flap_n: 2,
    flap_m: 3,
    min_locations: 2,
    created_at: '2026-12-01T10:00:00Z',
    updated_at: '2026-12-01T10:00:00Z',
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
