import { describe, expect, it } from 'vitest';
import { CHECK_KINDS, DEFAULT_MIN_LOCATIONS, type CheckKind } from './contract';
import { FAKE_SERVICE } from './fake';
import { agentTestError, build, denialText, draftSignature, fieldFromApi, initialValues, newDraft, probeSignature, signature, SPECS, testBody, testRefusal, type Draft } from './model';

const ctx = { nowMs: Date.UTC(2026, 11, 4, 12), timezone: 'Europe/Moscow' };
const draftOf = (kind: CheckKind, values: Record<string, string> = {}, extra: Partial<Draft> = {}): Draft => {
  const base = newDraft(kind, FAKE_SERVICE, ctx, ['fra', 'hel']);
  return { ...base, values: { ...base.values, ...values }, ...extra };
};
const errorsOf = (draft: Draft) => Object.keys(build(draft, FAKE_SERVICE, ctx).errors);

/** What a person has to type for each kind to get a valid check (the rest has defaults). */
const FILLED: Readonly<Record<CheckKind, Record<string, string>>> = {
  http: { path: '/push-api/health' },
  ssl: { host: 'gateway.padelapp.club' },
  dns: { name: 'gateway.padelapp.club', resolver: '1.1.1.1', expect_cidr: '84.201.0.0/16' },
  tcp: { host: 'smtp.padelapp.club', port: '587', banner: '220' },
  postgres: { host: 'rc1a-pg.mdb.yandexcloud.net', port: '6432', db: 'padel', user: 'monitor_ro', password: 'pg-monitor-password', ca: 'yc-root-ca' },
  redis: { host: 'redis.internal', username: 'monitor', password: 'redis-password', tls: '1', min_hit_rate: '80', max_mem_pct: '90' },
  rabbitmq: { mgmt_url: 'http://rabbit.internal:15672', auth: 'rabbitmq-admin' },
  kafka: { brokers: 'kafka-1:9092, kafka-2:9092', sasl: 'scram-sha-512', auth: 'kafka-mon', groups: 'events-*', min_brokers: '2' },
  k8s: { api_url: 'https://k8s.internal:6443', token: 'k8s-token', namespace: 'prod', selector: 'app.kubernetes.io/part-of=padel' },
  node: { url: 'http://10.0.0.5:9100' },
  heartbeat: { cron: '*/5 * * * *' },
};

describe('every kind of the contract', () => {
  it.each(CHECK_KINDS)('%s: a filled form is a valid body and a valid test body', (kind) => {
    const built = build(draftOf(kind, FILLED[kind]), FAKE_SERVICE, ctx);
    expect(built.errors).toEqual({});
    expect(built.body?.kind).toBe(kind);
    const test = testBody(built.body!, FAKE_SERVICE.id, FAKE_SERVICE.envs[0]!.envId, 'fra');
    expect(test).not.toBeNull();
    // the API refuses an HTTP test without its service (T-166) and judges every test by the environments of the service
    expect(test).toMatchObject({ kind, service_id: FAKE_SERVICE.id, env_id: FAKE_SERVICE.envs[0]!.envId });
  });

  it('a test body without a service id the contract accepts is never made', () => {
    const built = build(draftOf('http', FILLED['http']), FAKE_SERVICE, ctx);
    expect(testBody(built.body!, 'not-a-uuid', FAKE_SERVICE.envs[0]!.envId, 'fra')).toBeNull();
  });

  it.each(CHECK_KINDS.filter((k) => k !== 'heartbeat' && k !== 'http' && k !== 'node'))('%s: an empty form says which fields are required', (kind) => {
    expect(build(draftOf(kind), FAKE_SERVICE, ctx).body).toBeNull();
  });

  it('http: the draft that is empty apart from the defaults is invalid only by what is wrong (the path "/" is fine)', () => {
    expect(build(draftOf('http'), FAKE_SERVICE, ctx).body).not.toBeNull();
  });

  it('a heartbeat has no interval, timeout or locations in its body', () => {
    const body = build(draftOf('heartbeat', FILLED.heartbeat, { runFrom: [] }), FAKE_SERVICE, ctx).body!;
    expect(body).not.toHaveProperty('interval_s');
    expect(body).not.toHaveProperty('run_from');
    expect(body.config).toMatchObject({ cron: '*/5 * * * *', tz: 'Europe/Moscow', grace_min: 15 });
  });
});

describe('http', () => {
  it.each(['health', '', 'ftp://x', 'x/y'])('refuses a path that does not start with "/": %j', (path) => {
    expect(errorsOf(draftOf('http', { path }))).toContain('path');
  });
  it('refuses "//host", a backslash and whitespace in the path', () => {
    for (const path of ['//evil', '/a b', '/a\\b', '/a#b']) expect(errorsOf(draftOf('http', { path }))).toContain('path');
  });
  it('status takes a code, a class and a list; anything else is refused', () => {
    const body = (status: string) => build(draftOf('http', { status }), FAKE_SERVICE, ctx).body?.config['expect'];
    expect(body('204')).toEqual({ status: 204 });
    expect(body('2xx')).toEqual({ status: '2xx' });
    expect(body('200, 204')).toEqual({ status: [200, 204] });
    for (const bad of ['', 'ok', '99', '600', '7xx']) expect(errorsOf(draftOf('http', { status: bad }))).toContain('status');
  });
  it('a JSON condition needs a path that parses; the value is optional', () => {
    expect(errorsOf(draftOf('http', { jsonOn: '1', jsonPath: '' }))).toContain('jsonPath');
    expect(errorsOf(draftOf('http', { jsonOn: '1', jsonPath: '$.[' }))).toContain('jsonPath');
    expect(build(draftOf('http', { jsonOn: '1', jsonPath: '$.status', jsonEquals: 'ok' }), FAKE_SERVICE, ctx).body?.config['expect']).toEqual({ status: 200, json_path: '$.status', equals: 'ok' });
  });
  it('a header that would be a credential only takes a secret', () => {
    const row = { id: 'h1', name: 'Authorization', mode: 'literal' as const, value: 'Bearer abc', secret: '', prefix: '' };
    expect(errorsOf(draftOf('http', {}, { headers: [row] }))).toContain('header:h1');
    const ok = { ...row, mode: 'secret' as const, secret: 'gateway-health-token', prefix: 'Bearer ' };
    expect(build(draftOf('http', {}, { headers: [ok] }), FAKE_SERVICE, ctx).body?.config['headers']).toEqual([{ k: 'Authorization', secret: 'gateway-health-token', prefix: 'Bearer ' }]);
  });
  it('T-435: the credential header names of the server rule only take a secret too (any case, - or _)', () => {
    for (const name of ['PRIVATE-TOKEN', 'x-vault-token', 'api_key', 'ApiKey', 'X-Access-Token', 'X-Goog-Api-Key']) {
      const row = { id: 'h1', name, mode: 'literal' as const, value: 'abc', secret: '', prefix: '' };
      expect(errorsOf(draftOf('http', {}, { headers: [row] }))).toContain('header:h1');
    }
    const plain = { id: 'h1', name: 'X-Request-Id', mode: 'literal' as const, value: 'abc', secret: '', prefix: '' };
    expect(errorsOf(draftOf('http', {}, { headers: [plain] }))).not.toContain('header:h1');
  });
});

describe('common settings', () => {
  it('interval below 30 s, above a day or not a number is refused (rule of core)', () => {
    for (const interval of ['29', '86401', '1.5', 'abc', '']) expect(errorsOf(draftOf('http', { interval }))).toContain('interval');
    expect(errorsOf(draftOf('http', { interval: '30' }))).not.toContain('interval');
  });
  it('timeout needs 1 to 600000 ms', () => {
    for (const timeout of ['0', '600001', 'x']) expect(errorsOf(draftOf('http', { timeout }))).toContain('timeout');
  });
  it('needs a location and an environment', () => {
    expect(errorsOf(draftOf('http', {}, { runFrom: [] }))).toContain('runFrom');
    expect(errorsOf(draftOf('http', {}, { envIds: [] }))).toContain('envIds');
  });
  it('all environments of the service are sent as null, a part of them as a list', () => {
    const all = FAKE_SERVICE.envs.map((e) => e.envId);
    expect(build(draftOf('http'), FAKE_SERVICE, ctx).body?.['env_ids']).toBeNull();
    expect(build(draftOf('http', {}, { envIds: [all[0]!] }), FAKE_SERVICE, ctx).body?.['env_ids']).toEqual([all[0]]);
  });
  it('min_locations of a new check is the contract default 1 (Q-20, T-423), whatever the number of locations', () => {
    expect(DEFAULT_MIN_LOCATIONS).toBe(1);
    expect(build(draftOf('http', {}, { runFrom: ['fra'] }), FAKE_SERVICE, ctx).body?.['min_locations']).toBe(1);
    expect(build(draftOf('http', {}, { runFrom: ['fra', 'hel', 'msk'] }), FAKE_SERVICE, ctx).body?.['min_locations']).toBe(1);
    expect(build(draftOf('http', {}, { runFrom: ['fra', 'agent:00000000-0000-4000-8000-000000000b01'] }), FAKE_SERVICE, ctx).body?.['min_locations']).toBe(1);
    // a heartbeat has no locations and sends none
    const heartbeat = build(draftOf('heartbeat', FILLED.heartbeat, { runFrom: [] }), FAKE_SERVICE, ctx).body;
    expect(heartbeat).not.toBeNull();
    expect(heartbeat).not.toHaveProperty('min_locations');
  });
});

describe('rules between fields', () => {
  it('ssl: critical period not above the warning one', () => {
    expect(errorsOf(draftOf('ssl', { ...FILLED.ssl, warn_days: '3', crit_days: '14' }))).toContain('crit_days');
  });
  it('redis: a user needs a password; kafka: min brokers within the list, critical lag not below warning', () => {
    expect(errorsOf(draftOf('redis', { host: 'r', username: 'u' }))).toContain('password');
    expect(errorsOf(draftOf('kafka', { ...FILLED.kafka, min_brokers: '3' }))).toContain('min_brokers');
    expect(errorsOf(draftOf('kafka', { ...FILLED.kafka, max_lag: '5000', crit_lag: '100' }))).toContain('crit_lag');
  });
  it('kafka: a SASL mechanism needs its login secret', () => {
    expect(errorsOf(draftOf('kafka', { ...FILLED.kafka, auth: '' }))).toContain('auth');
    expect(build(draftOf('kafka', { ...FILLED.kafka, sasl: '', auth: '' }), FAKE_SERVICE, ctx).body).not.toBeNull();
  });
  it('node: thresholds keep the critical level stricter; cpu may have none', () => {
    expect(errorsOf(draftOf('node', { ...FILLED.node, disk_w: '95', disk_c: '80' }))).toContain('disk_c');
    const body = build(draftOf('node', { ...FILLED.node, cpu_c: '' }), FAKE_SERVICE, ctx).body;
    expect(body?.config['cpu']).toEqual([90, null]);
  });
  it('dns: a CIDR only goes with A and AAAA and has to be of that family', () => {
    expect(errorsOf(draftOf('dns', { ...FILLED.dns, type: 'A', expect_cidr: '2001:db8::/32' }))).toContain('expect_cidr');
    expect(build(draftOf('dns', { ...FILLED.dns, type: 'MX', expect_cidr: 'junk' }), FAKE_SERVICE, ctx).body).not.toBeNull();
  });
  it('heartbeat: a schedule that never fires and an unknown zone are refused', () => {
    expect(errorsOf(draftOf('heartbeat', { cron: '0 0 31 2 *' }))).toContain('cron');
    expect(errorsOf(draftOf('heartbeat', { cron: '* * * * *', tz: 'Mars/Base' }))).toContain('tz');
    expect(errorsOf(draftOf('heartbeat', { cron: '* *' }))).toContain('cron');
  });
  it('a secret is sent as a reference by name and never as a value', () => {
    const body = build(draftOf('postgres', FILLED.postgres), FAKE_SERVICE, ctx).body!;
    expect(body.config['password']).toEqual({ secret: 'pg-monitor-password' });
    expect(body.config['ca']).toEqual({ secret: 'yc-root-ca' });
  });
});

describe('booleans', () => {
  it.each(CHECK_KINDS)('%s: every boolean switched off still gives a valid body', (kind) => {
    const off = Object.fromEntries(SPECS[kind].fields.filter((f) => f.type === 'bool').map((f) => [f.id, '']));
    const filled = { ...FILLED[kind], ...off };
    // a secret that only a switched-on boolean shows (the CA) is not asked for when the switch is off
    const built = build(draftOf(kind, filled), FAKE_SERVICE, ctx);
    expect(built.errors).toEqual({});
    expect(built.body).not.toBeNull();
  });
  it('postgres without SSL sends reject_unauthorized false (the contract requires it) and no CA', () => {
    const body = build(draftOf('postgres', { ...FILLED.postgres, ssl: '' }), FAKE_SERVICE, ctx).body!;
    expect(body.config).toMatchObject({ ssl: false, reject_unauthorized: false });
    expect(body.config).not.toHaveProperty('ca');
  });
});

describe('errors of fields that are not on the screen', () => {
  it('a field of the contract that no control shows has no field of its own', () => {
    const pg = draftOf('postgres', { ...FILLED.postgres, ssl: '' });
    expect(fieldFromApi(pg, 'config.reject_unauthorized')).toBeNull();
    expect(fieldFromApi(pg, 'min_locations')).toBeNull();
    expect(fieldFromApi(pg, 'flap_n')).toBeNull();
    expect(fieldFromApi({ ...pg, values: { ...pg.values, ssl: '1' } }, 'config.reject_unauthorized')).toBe('reject_unauthorized');
    expect(fieldFromApi(pg, 'interval_s')).toBe('interval');
    expect(fieldFromApi(draftOf('heartbeat', FILLED.heartbeat), 'interval_s')).toBeNull();
    expect(fieldFromApi(draftOf('http'), 'config.expect.status')).toBe('status');
    expect(fieldFromApi(draftOf('http'), undefined)).toBeNull();
  });
});

describe('headers', () => {
  it('a missing name is the error of the name, a missing secret the error of the value', () => {
    const row = { id: 'h1', name: '', mode: 'secret' as const, value: '', secret: '', prefix: '' };
    expect(errorsOf(draftOf('http', {}, { headers: [row] }))).toEqual(['header:h1:name']);
    expect(errorsOf(draftOf('http', {}, { headers: [{ ...row, name: 'X-Token' }] }))).toEqual(['header:h1']);
  });
});

describe('signature', () => {
  it('changes with any edit, including the environment of the test, its address and the enabled environments', () => {
    const d = draftOf('http');
    const e1 = FAKE_SERVICE.envs[0]!.envId;
    const s = signature(d, e1, 'fra', FAKE_SERVICE);
    expect(signature(d, e1, 'fra', FAKE_SERVICE)).toBe(s);
    expect(signature({ ...d, values: { ...d.values, path: '/x' } }, e1, 'fra', FAKE_SERVICE)).not.toBe(s);
    expect(signature({ ...d, runFrom: ['fra'] }, e1, 'fra', FAKE_SERVICE)).not.toBe(s);
    expect(signature(d, FAKE_SERVICE.envs[1]!.envId, 'fra', FAKE_SERVICE)).not.toBe(s);
    const moved = { ...FAKE_SERVICE, envs: FAKE_SERVICE.envs.map((e, i) => (i === 0 ? { ...e, baseUrl: 'https://other.example' } : e)) };
    expect(signature(d, e1, 'fra', moved)).not.toBe(s);
    const off = { ...FAKE_SERVICE, envs: FAKE_SERVICE.envs.map((e, i) => (i === 1 ? { ...e, enabled: false } : e)) };
    expect(signature(d, e1, 'fra', off)).not.toBe(s);
    expect(initialValues('http', ctx)['path']).toBe('/');
  });

  it('T-455: the locations and the environments count as sets, the location and environment of the run as they are', () => {
    const [e1, e2] = [FAKE_SERVICE.envs[0]!.envId, FAKE_SERVICE.envs[1]!.envId];
    const d = { ...draftOf('http'), runFrom: ['fra', 'hel', 'msk'], envIds: [e1, e2] };
    const s = signature(d, e1, 'fra', FAKE_SERVICE);
    // a box unticked and ticked again moves to the end: no edit, the passed test stays fresh
    expect(signature({ ...d, runFrom: ['fra', 'msk', 'hel'], envIds: [e2, e1] }, e1, 'fra', FAKE_SERVICE)).toBe(s);
    expect(probeSignature({ ...d, runFrom: ['msk', 'hel', 'fra'] })).toBe(probeSignature(d));
    expect(draftSignature({ ...d, runFrom: ['hel', 'fra', 'msk'] })).toBe(draftSignature(d));
    // another set is an edit
    expect(signature({ ...d, runFrom: ['fra', 'hel'] }, e1, 'fra', FAKE_SERVICE)).not.toBe(s);
    expect(signature({ ...d, envIds: [e1] }, e1, 'fra', FAKE_SERVICE)).not.toBe(s);
    expect(probeSignature({ ...d, runFrom: ['fra', 'hel'] })).not.toBe(probeSignature(d));
    // where the test ran still counts on its own
    expect(signature(d, e1, 'hel', FAKE_SERVICE)).not.toBe(s);
  });
});

describe('T-426: the text of a denial (auth_failed = 401, forbidden = 403)', () => {
  it('a check with a token names the status and the token; one with a login names the credentials', () => {
    for (const kind of ['k8s', 'node'] as const) {
      expect(denialText('auth_failed', kind)).toEqual({ key: 'failureAuthToken', detail: null });
      expect(denialText('forbidden', kind)).toEqual({ key: 'failureForbiddenToken', detail: null });
    }
    for (const kind of ['postgres', 'redis', 'rabbitmq', 'kafka'] as const) {
      expect(denialText('auth_failed', kind)).toEqual({ key: 'failureAuthLogin', detail: null });
      expect(denialText('forbidden', kind)).toEqual({ key: 'failureForbiddenLogin', detail: null });
    }
  });

  it('the params of the stored text stay as data', () => {
    expect(denialText('auth_failed (host=db.example.com)', 'kafka')).toEqual({ key: 'failureAuthLogin', detail: 'host=db.example.com' });
    expect(denialText('forbidden (a=1, b=x (y))', 'k8s')).toEqual({ key: 'failureForbiddenToken', detail: 'a=1, b=x (y)' });
  });

  it('anything else is not a denial', () => {
    for (const error of [null, '', 'auth_failed ()', 'auth_failed (', 'auth_failed (x', 'auth_failedx', 'forbidden_x', ' forbidden', 'forbidden ', 'FORBIDDEN', 'scheme_forbidden', 'checks: forbidden', 'HTTP 403', 'timeout']) {
      expect(denialText(error, 'k8s'), String(error)).toBeNull();
    }
    expect(denialText(`auth_failed (${'x'.repeat(1000)})`, 'k8s')).toBeNull();
    expect(denialText(`auth_failed (${'x'.repeat(986)})`, 'k8s')).toEqual({ key: 'failureAuthToken', detail: 'x'.repeat(986) });
  });
});

describe('T-419: a refused test and the answer of an agent run', () => {
  const AGENT = 'agent:00000000-0000-4000-8000-000000000b01';
  const run = (from: string, noAddress = false) => ({ from, envName: 'production', noAddress });
  const pg = draftOf('postgres', FILLED.postgres, { runFrom: [AGENT] });

  it('the codes of an agent run have texts; anything else (or none) is data', () => {
    expect(['agent_offline', 'timeout', 'busy', 'unsupported', 'agent_error', 'secret_missing', 'internal_error'].map(agentTestError)).toEqual([
      'testAgentOffline', 'testAgentTimeout', 'testAgentBusy', 'testAgentUnsupported', 'testAgentError', 'testAgentSecretMissing', 'testAgentError',
    ]);
    expect(agentTestError(null)).toBeNull();
    expect(agentTestError('constructor')).toBeNull();
    expect(agentTestError('ENOTFOUND')).toBeNull();
  });

  it('an agent run: the agent and its environment go to the locations, a secret to its own field', () => {
    expect(testRefusal(pg, { code: 'validation_failed', field: 'body.run_from' }, run(AGENT))).toEqual({ message: { key: 'testAgentForeign' }, field: { id: 'runFrom', problem: { key: 'testAgentForeign' } } });
    const env = { key: 'testAgentEnv', params: { env: 'production' } };
    expect(testRefusal(pg, { code: 'validation_failed', field: 'body.env_id' }, run(AGENT))).toEqual({ message: env, field: { id: 'runFrom', problem: env } });
    const secret = { key: 'testSecretRefused', params: { env: 'production' } };
    expect(testRefusal(pg, { code: 'validation_failed', field: 'body.config.password.secret' }, run(AGENT))).toEqual({ message: secret, field: { id: 'password', problem: secret } });
    const header = { id: 'h1', name: 'Authorization', mode: 'secret' as const, value: '', secret: 'gateway-health-token', prefix: 'Bearer ' };
    const http = draftOf('http', FILLED.http, { runFrom: [AGENT], headers: [header] });
    expect(testRefusal(http, { code: 'validation_failed', field: 'body.config.headers.0.secret' }, run(AGENT)).field).toEqual({ id: 'header:h1', problem: secret });
  });

  it('an HTTP service with no address there is not blamed on the agent', () => {
    const http = draftOf('http', FILLED.http, { runFrom: [AGENT] });
    expect(testRefusal(http, { code: 'validation_failed', field: 'body.env_id' }, run(AGENT, true))).toEqual({ message: { key: 'testErrorRejected' }, field: null });
  });

  it('a cloud run: run_from is the generic refusal at the locations; a 409 asks for an agent; a 409 on the kind names no field', () => {
    const cloud = draftOf('postgres', FILLED.postgres);
    expect(testRefusal(cloud, { code: 'validation_failed', field: 'body.run_from' }, run('fra'))).toEqual({ message: { key: 'testErrorRejected' }, field: { id: 'runFrom', problem: { key: 'serverRefusedField' } } });
    expect(testRefusal(cloud, { code: 'invalid_state', field: 'body.run_from' }, run('fra'))).toEqual({ message: { key: 'testErrorCloudAddress' }, field: null });
    expect(testRefusal(cloud, { code: 'invalid_state', field: 'body.kind' }, run(AGENT))).toEqual({ message: { key: 'testErrorKind' }, field: null });
    expect(testRefusal(cloud, { code: 'validation_failed', field: undefined }, run('fra'))).toEqual({ message: { key: 'testErrorRejected' }, field: null });
    // a secret is refused on a cloud run too (no such secret, wrong type, no value, unreadable, not fit for a header): the same text
    const secret = { key: 'testSecretRefused', params: { env: 'production' } };
    expect(testRefusal(cloud, { code: 'validation_failed', field: 'body.config.password.secret' }, run('fra'))).toEqual({ message: secret, field: { id: 'password', problem: secret } });
    expect(testRefusal(cloud, { code: 'validation_failed', field: 'body.config.ca.secret' }, run('hel'))).toEqual({ message: secret, field: { id: 'ca', problem: secret } });
  });
});
