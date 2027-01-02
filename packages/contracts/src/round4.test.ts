// Review round 3 (N1-N3 and the small points) and the contract gaps found by the checkers and the database.
// Each test here is red on the commit 050b481 (the new keys, rules and exports do not exist there, or the old rule
// accepted the value).
import { readFileSync } from 'node:fs';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { CreateCheckRequest, UpdateCheckRequest, Check } from './checks/index.ts';
import {
  JsonPayload,
  isKnown,
  isCidr,
  isDnsName,
  isValidJsonPath,
  parseLoginSecret,
  regionUrl,
  regionEndpoints,
  toClient,
  type UnknownVariant,
} from './common/index.ts';
import { endpoints } from './all-endpoints.ts';
import { Incident, IncidentEvent } from './incidents/index.ts';
import { ApiToken } from './orgs/index.ts';
import { CreateSecretRequest, UpdateSecretRequest } from './secrets/index.ts';
import { StatusPage } from './status-pages/index.ts';

const ID = '018f3b5e-7c1a-7b2c-8d3e-4f5a6b7c8d9e';
const AT = '2026-12-01T10:00:00+03:00';
const find = (id: string) => endpoints.find((e) => e.id === id);

describe('N1: the notification rules of a member need a membership', () => {
  it('get and put are viewer; the rest of me.* stays "signed in"', () => {
    expect(find('me.notificationRules.get')?.minRole).toBe('viewer');
    expect(find('me.notificationRules.put')?.minRole).toBe('viewer');
    for (const id of ['me.get', 'me.update', 'me.sessions.list', 'me.sessions.revoke', 'me.mfa.setup', 'me.mfa.enable', 'me.devices.register', 'me.pairingCode']) {
      expect(find(id)?.minRole, id).toBe('user');
    }
  });
});

describe('N2: an own __proto__ key is refused at every level', () => {
  it('as JSON.parse produces it', () => {
    expect(JsonPayload.safeParse(JSON.parse('{"__proto__":{"polluted":1}}')).success).toBe(false);
    expect(JsonPayload.safeParse(JSON.parse('{"a":{"__proto__":{"polluted":1}}}')).success).toBe(false);
    expect(JsonPayload.safeParse(JSON.parse('{"a":[{"b":{"__proto__":1}}]}')).success).toBe(false);
    expect(JsonPayload.safeParse(JSON.parse('{"__proto__":null}')).success).toBe(false);
  });
  it('a merge of what is accepted cannot pollute the prototype, and a name that only looks like it is fine', () => {
    const parsed = JsonPayload.parse(JSON.parse('{"proto":1,"constructor":{"x":1},"__proto":2}'));
    const target: Record<string, unknown> = {};
    Object.assign(target, parsed);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(Object.keys(parsed).sort()).toEqual(['__proto', 'constructor', 'proto']);
  });
  it('the schemas that carry a payload refuse it as well', () => {
    const polluted: unknown = JSON.parse('{"__proto__":{"polluted":1}}');
    expect(IncidentEvent.safeParse({ id: ID, at: AT, type: 'note', actor_id: null, data: polluted }).success).toBe(false);
  });
});

describe('N3: the client schema of a JsonPayload requires a plain object', () => {
  const event = { id: ID, at: AT, type: 'note', actor_id: null };
  const client = toClient(IncidentEvent, { unknownVariants: false });
  it('refuses a number, a string, an array and null where the server sends an object', () => {
    for (const bad of [5, 'x', [], [1], null, true]) expect(client.safeParse({ ...event, data: bad }).success, JSON.stringify(bad)).toBe(false);
  });
  it('accepts an object, also one beyond the server bounds (the client repeats no bound)', () => {
    expect(client.safeParse({ ...event, data: { a: 1 } }).success).toBe(true);
    const huge = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`k${String(i)}`, i]));
    expect(IncidentEvent.safeParse({ ...event, data: huge }).success).toBe(false);
    expect(client.safeParse({ ...event, data: huge }).success).toBe(true);
  });
  it('the same for a nullable payload and for the status page options', () => {
    const incident = {
      id: ID, number: 1, env_id: ID, root_check_id: null, root_service_id: null, severity: 'critical', status: 'triggered', title: 't',
      started_at: AT, acked_at: null, acked_by: null, resolved_at: null, escalated: false, escalation_level: 0, manual: false, has_postmortem: false, last_notified_at: null, policy_id: null, escalate_at: null, ai_summary: null,
    };
    const c = toClient(Incident, { unknownVariants: false });
    expect(c.safeParse({ ...incident, ai_summary: 5 }).success).toBe(false);
    expect(c.safeParse({ ...incident, ai_summary: { text: 'x' } }).success).toBe(true);
    const page = { id: ID, name: 'n', slug: 'abc', custom_domain: null, domain_verified_at: null, components: [] };
    expect(toClient(StatusPage, { unknownVariants: false }).safeParse({ ...page, options: 5 }).success).toBe(false);
    expect(toClient(StatusPage, { unknownVariants: false }).safeParse({ ...page, options: {} }).success).toBe(true);
  });
});

describe('isKnown narrows the known variants of an open parse without a cast', () => {
  const openCheck = toClient(Check);
  const row = (kind: string, config: unknown) => ({
    id: ID, service_id: ID, kind, config, interval_s: 30, timeout_ms: 5000, severity: 'critical', run_from: ['fra'], env_ids: null, flap_n: 2, flap_m: 3, min_locations: 2, created_at: AT, updated_at: AT,
  });
  it('an unknown kind is kept by the open parse and is not known; a known one is', () => {
    const known = isKnown(Check);
    const tcp = openCheck.parse(row('tcp', { host: 'db', port: 5432 }));
    const alien = openCheck.parse(row('mongodb', { x: 1 }));
    expect(known(tcp)).toBe(true);
    expect(known(alien)).toBe(false);
    expect(known(row('tcp', { host: 'db' }))).toBe(false); // a broken known kind is not "known"
  });
  it('after the guard the union narrows by kind (compile-time)', () => {
    const known = isKnown(Check);
    const item = openCheck.parse(row('tcp', { host: 'db', port: 5432 }));
    expectTypeOf(item).toMatchTypeOf<unknown>();
    if (known(item) && item.kind === 'tcp') {
      expectTypeOf(item.config.port).toBeNumber();
      expect(item.config.port).toBe(5432);
    } else {
      throw new Error('not narrowed');
    }
    expectTypeOf<UnknownVariant>().toExtend<{ readonly [key: string]: unknown }>();
  });
});

describe('regional URLs: a descriptor path is not prefixed twice', () => {
  it('origin + a full path', () => {
    expect(regionEndpoints('ru').origin).toBe('https://app.dozor.run');
    expect(regionUrl('ru', '/api/v1/orgs/{org}', { org: 'abc' })).toBe('https://app.dozor.run/api/v1/orgs/abc');
    expect(regionUrl('eu', '/public/v1/{page}/status', { page: 'companyapp' })).toBe('https://app.dozor.run/public/v1/companyapp/status');
    expect(regionUrl('eu', '/api/v1/me')).not.toContain('/api/v1/api/v1');
  });
});

describe('database rules: api tokens and the environments of a check', () => {
  const token = { id: ID, name: 'ci', scopes: ['deploys:write'], env_scope: null, expires_at: null, last_used_at: null, created_by: ID, prefix: 'dz_ci_abcdefghijkl' };
  it('created_by is null when the creator has left; the mask is 18 characters', () => {
    expect(token.prefix).toHaveLength(18);
    expect(ApiToken.safeParse(token).success).toBe(true);
    expect(ApiToken.safeParse({ ...token, created_by: null }).success).toBe(true);
    expect(ApiToken.safeParse({ ...token, prefix: 'x'.repeat(33) }).success).toBe(false);
  });
  it('env_ids is null (all) or a non-empty list, never an empty list', () => {
    const base = { kind: 'tcp', config: { host: 'db', port: 5432 }, run_from: ['fra'] };
    expect(CreateCheckRequest.safeParse({ ...base, env_ids: null }).success).toBe(true);
    expect(CreateCheckRequest.safeParse({ ...base, env_ids: [ID] }).success).toBe(true);
    expect(CreateCheckRequest.safeParse({ ...base, env_ids: [] }).success).toBe(false);
    expect(UpdateCheckRequest.safeParse({ kind: 'tcp', env_ids: [] }).success).toBe(false);
    expect(UpdateCheckRequest.safeParse({ kind: 'tcp', env_ids: null }).success).toBe(true);
  });
});

describe('HTTP check: headers, JSON path, paths', () => {
  const http = (over: object) => CreateCheckRequest.safeParse({ kind: 'http', run_from: ['fra'], config: { method: 'GET', path: '/', expect: { status: 200 }, ...over } }).success;
  it('refuses the headers the HTTP client owns, in any case, as literal and as secret', () => {
    for (const k of ['Host', 'host', 'Content-Length', 'Transfer-Encoding', 'Connection', 'Keep-Alive', 'TE', 'Trailer', 'Upgrade', 'Proxy-Connection', 'Proxy-Authorization']) {
      expect(http({ headers: [{ k, v: 'x' }] }), k).toBe(false);
      expect(http({ headers: [{ k, secret: 'a-secret' }] }), `${k} secret`).toBe(false);
    }
    expect(http({ headers: [{ k: 'X-Request-Id', v: 'x' }, { k: 'Accept', v: 'application/json' }] })).toBe(true);
  });
  it('a value is printable ASCII or latin-1 on one line', () => {
    for (const v of ['a\u0000b', 'a\tb', 'a\u007fb', 'a\u0085b', 'a\r\nb', 'Ж', 'caf€']) expect(http({ headers: [{ k: 'X-A', v }] }), JSON.stringify(v)).toBe(false);
    for (const v of ['plain', 'café', 'a b', '']) expect(http({ headers: [{ k: 'X-A', v }] }), JSON.stringify(v)).toBe(true);
    expect(http({ headers: [{ k: 'Authorization', secret: 's', prefix: 'BearerЖ' }] })).toBe(false);
  });
  it('json_path: at most 256 characters, the grammar of core', () => {
    const jp = (json_path: string) => http({ expect: { status: 200, json_path } });
    for (const ok of ['$', '$.a.b', '$.a[0]', "$['a-b']", '$["x"][2].y', 'body.status', 'body[0]']) expect(jp(ok), ok).toBe(true);
    for (const bad of ['', 'a.b', '$.', '$..a', '$.a[01]', '$.a[-1]', '$.a[*]', '$.a[?(@.x)]', '$[a]', '$.1a', '$.a b', 'bodyx', `$.${'a'.repeat(255)}`, `$${'.a'.repeat(33)}`]) expect(jp(bad), bad).toBe(false);
    expect(jp(`$.${'a'.repeat(254)}`)).toBe(true); // 256 characters
    expect(isValidJsonPath(`$.${'a'.repeat(254)}`)).toBe(true);
    expect(isValidJsonPath(`$.${'a'.repeat(255)}`)).toBe(false);
  });
  it('the segment limit is 32', () => {
    expect(isValidJsonPath(`$${'.a'.repeat(32)}`)).toBe(true);
    expect(isValidJsonPath(`$${'.a'.repeat(33)}`)).toBe(false);
  });
});

describe('DNS check: a name is not an IP, expect_cidr is a real CIDR of the family', () => {
  const dns = (over: object) => CreateCheckRequest.safeParse({ kind: 'dns', run_from: ['fra'], config: { name: 'example.com', ...over } }).success;
  it('the name', () => {
    for (const ok of ['example.com', 'a.b.c', 'xn--e1afmkfd.xn--p1ai', 'localhost']) expect(dns({ name: ok }), ok).toBe(true);
    for (const bad of ['10.0.0.1', '127.1', '0x7f000001', '::1', '2130706433', '999.1.1.1', '01.2.3.4']) expect(dns({ name: bad }), bad).toBe(false);
    expect(isDnsName('0x7f.example.com')).toBe(true);
    expect(isDnsName('example.0x7f')).toBe(false);
  });
  it('expect_cidr needs type A (IPv4) or AAAA (IPv6) and no host bits', () => {
    expect(dns({ type: 'A', expect_cidr: '10.0.0.0/8' })).toBe(true);
    expect(dns({ expect_cidr: '10.0.0.0/8' })).toBe(true); // the type defaults to A
    expect(dns({ type: 'AAAA', expect_cidr: '2001:db8::/32' })).toBe(true);
    for (const bad of ['10.0.0.1/8', '10.0.0.0/33', '10.0.0.0', '10.0.0.0/', '/8', '10.0.0.0/08', '10.0.0.0/8/8', '256.0.0.0/8', '2001:db8::/32', 'x/8', '10.0.0.0/-1']) {
      expect(dns({ type: 'A', expect_cidr: bad }), bad).toBe(false);
    }
    for (const bad of ['10.0.0.0/8', '2001:db8::1/32', '2001:db8::/129', '2001:db8::/32/1', ':::/0', '1:2:3:4:5:6:7:8:9/64', '2001:db8:::1/64']) {
      expect(dns({ type: 'AAAA', expect_cidr: bad }), bad).toBe(false);
    }
    for (const type of ['CNAME', 'MX', 'TXT', 'NS']) expect(dns({ type, expect_cidr: '10.0.0.0/8' }), type).toBe(false);
    expect(dns({ type: 'CNAME' })).toBe(true);
  });
  it('isCidr: the edges', () => {
    expect(isCidr('0.0.0.0/0', 4)).toBe(true);
    expect(isCidr('255.255.255.255/32', 4)).toBe(true);
    expect(isCidr('192.168.1.128/25', 4)).toBe(true);
    expect(isCidr('192.168.1.129/25', 4)).toBe(false);
    expect(isCidr('::/0', 6)).toBe(true);
    expect(isCidr('::1/128', 6)).toBe(true);
    expect(isCidr('fe80::/10', 6)).toBe(true);
    expect(isCidr('fe80::1/10', 6)).toBe(false);
    expect(isCidr('1:2:3:4:5:6:7:8/128', 6)).toBe(true);
    expect(isCidr('::/129', 6)).toBe(false);
  });
});

describe('Kafka: tls, ca, minimum brokers, critical lag, auth', () => {
  const base = { brokers: ['k1:9092', 'k2:9092'], tls: true, min_brokers: 2, groups: 'g', max_lag: 5000 };
  const kafka = (over: object) => CreateCheckRequest.safeParse({ kind: 'kafka', run_from: ['fra'], config: { ...base, ...over } }).success;
  it('the base config is valid', () => {
    expect(kafka({})).toBe(true);
  });
  it('tls is required; a CA needs tls', () => {
    expect(CreateCheckRequest.safeParse({ kind: 'kafka', run_from: ['fra'], config: { brokers: ['k1:9092'], min_brokers: 1, groups: 'g' } }).success).toBe(false);
    expect(kafka({ ca: { secret: 'kafka-ca' } })).toBe(true);
    expect(kafka({ tls: false, ca: { secret: 'kafka-ca' } })).toBe(false);
  });
  it('min_brokers is 1..number of brokers', () => {
    expect(kafka({ min_brokers: 1 })).toBe(true);
    expect(kafka({ min_brokers: 0 })).toBe(false);
    expect(kafka({ min_brokers: 3 })).toBe(false);
  });
  it('crit_lag is not below max_lag', () => {
    expect(kafka({ crit_lag: 5000 })).toBe(true);
    expect(kafka({ crit_lag: 50_000 })).toBe(true);
    expect(kafka({ crit_lag: 4999 })).toBe(false);
  });
  it('sasl and auth go together', () => {
    expect(kafka({ sasl: 'plain', auth: { secret: 'k-login' } })).toBe(true);
    expect(kafka({ sasl: 'plain' })).toBe(false);
    expect(kafka({ auth: { secret: 'k-login' } })).toBe(false);
  });
});

describe('Kubernetes: api address, token, ca, ready percent, namespace', () => {
  const base = { api_url: 'https://kubernetes.example.com:6443', token: { secret: 'k8s-token' }, namespace: 'prod', selector: 'app=api', min_ready_pct: 80 };
  const k8s = (over: object) => CreateCheckRequest.safeParse({ kind: 'k8s', run_from: ['fra'], config: { ...base, ...over } }).success;
  it('the base config is valid', () => {
    expect(k8s({})).toBe(true);
    expect(k8s({ ca: { secret: 'k8s-ca' } })).toBe(true);
  });
  it('the API address is https without credentials, query or fragment', () => {
    for (const bad of ['http://k.example.com', 'https://u:p@k.example.com', 'https://k.example.com?x=1', 'https://k.example.com#f', 'https://k\n.example.com', 'k.example.com']) expect(k8s({ api_url: bad }), bad).toBe(false);
    expect(k8s({ api_url: 'https://k.example.com/prefix' })).toBe(true);
  });
  it('the token is a secret reference, not a value', () => {
    expect(k8s({ token: 'eyJhbGciOi' })).toBe(false);
    const without: Record<string, unknown> = { ...base, token: undefined };
    expect(CreateCheckRequest.safeParse({ kind: 'k8s', run_from: ['fra'], config: without }).success).toBe(false);
  });
  it('the namespace is a DNS label: no dot, no dots segment, lower case, at most 63', () => {
    for (const bad of ['.', '..', 'a.b', 'A', '-a', 'a-', 'a_b', 'a'.repeat(64), '', 'a b', '%2e%2e']) expect(k8s({ namespace: bad }), bad).toBe(false);
    for (const ok of ['a', 'kube-system', 'a'.repeat(63), '0abc']) expect(k8s({ namespace: ok }), ok).toBe(true);
  });
  it('ready percent is 1..100; the selector has the characters the checker reads', () => {
    expect(k8s({ min_ready_pct: 100 })).toBe(true);
    expect(k8s({ min_ready_pct: 1 })).toBe(true);
    expect(k8s({ min_ready_pct: 0 })).toBe(false);
    expect(k8s({ min_ready_pct: 101 })).toBe(false);
    expect(k8s({ selector: 'app=api\n' })).toBe(false);
    expect(k8s({ selector: "a=b;c=d" })).toBe(false);
  });
});

describe('node-exporter, Redis, RabbitMQ, Postgres: what is saved can run', () => {
  const run = (kind: string, config: object) => CreateCheckRequest.safeParse({ kind, run_from: ['fra'], config }).success;
  it('node: a CA only for an https url', () => {
    expect(run('node', { url: 'https://n.example.com:9100/metrics', ca: { secret: 'node-ca' } })).toBe(true);
    expect(run('node', { url: 'http://n.example.com:9100/metrics', ca: { secret: 'node-ca' } })).toBe(false);
  });
  it('redis: ACL user name, reject_unauthorized, a CA only with tls', () => {
    const redis = (over: object) => run('redis', { host: 'r', port: 6379, tls: true, password: { secret: 'p' }, ...over });
    expect(redis({ username: 'dozor', reject_unauthorized: false, ca: { secret: 'c' } })).toBe(true);
    expect(redis({ username: 'a b' })).toBe(false);
    expect(redis({ username: 'a\nb' })).toBe(false);
    expect(redis({ username: '' })).toBe(false);
    expect(run('redis', { host: 'r', port: 6379, tls: true, username: 'dozor' })).toBe(false); // a user name needs a password
    expect(run('redis', { host: 'r', port: 6379, tls: false, ca: { secret: 'c' } })).toBe(false);
    expect(redis({ reject_unauthorized: 'no' })).toBe(false);
  });
  it('rabbitmq: ca and reject_unauthorized for https only, the management url is a plain base', () => {
    const mq = (over: object) => run('rabbitmq', { mgmt_url: 'https://mq.example.com:15672', auth: { secret: 'a' }, vhost: '/', ...over });
    expect(mq({ ca: { secret: 'private-ca' }, reject_unauthorized: true })).toBe(true);
    expect(mq({ mgmt_url: 'http://mq.example.com:15672', ca: { secret: 'private-ca' } })).toBe(false);
    for (const bad of ['https://mq.example.com?x=1', 'https://mq.example.com#f', 'https://mq.example.com/?', 'https://mq.example.com:0', 'https://mq.example.com/#']) expect(mq({ mgmt_url: bad }), bad).toBe(false);
    expect(mq({ mgmt_url: 'https://mq.example.com/prefix' })).toBe(true);
  });
  it('rabbitmq: vhost and queue mask can be sent', () => {
    const mq = (over: object) => run('rabbitmq', { mgmt_url: 'https://mq.example.com', auth: { secret: 'a' }, vhost: '/', ...over });
    for (const bad of ['', '.', '..', 'a\u0000b', 'a\nb', 'a\u007fb', 'a\u0085b']) expect(mq({ vhost: bad }), JSON.stringify(bad)).toBe(false);
    for (const ok of ['/', 'prod', 'a.b', '...', 'a b']) expect(mq({ vhost: ok }), ok).toBe(true);
    for (const bad of ['', 'a\u0000b', 'a\nb', 'a\u009fb']) expect(mq({ queues: bad }), JSON.stringify(bad)).toBe(false);
    expect(mq({ queues: 'events-*' })).toBe(true);
  });
  it('postgres: names without control characters', () => {
    const pg = (over: object) => run('postgres', { host: 'db', port: 5432, db: 'app', user: 'dozor', password: { secret: 'p' }, ssl: true, reject_unauthorized: true, ...over });
    expect(pg({})).toBe(true);
    expect(pg({ db: 'a\u0000b' })).toBe(false);
    expect(pg({ user: 'a\nb' })).toBe(false);
  });
});

describe('secrets: what is saved can be used', () => {
  const create = (type: string, value: string) => CreateSecretRequest.safeParse({ name: 'pw', type, values: [{ env_id: null, value }] }).success;
  it('NUL in any secret value is refused (a Postgres password cannot hold it)', () => {
    const nul = String.fromCharCode(0);
    for (const type of ['password', 'login', 'token', 'ca_cert']) expect(create(type, type === 'login' ? `u:p${nul}q` : `p${nul}q`), type).toBe(false);
    expect(create('password', 'p q')).toBe(true);
  });
  it('a login secret is username:password; the user name has no colon', () => {
    expect(create('login', 'dozor:s3cret')).toBe(true);
    expect(create('login', 'dozor:pa:ss')).toBe(true); // the password may hold colons
    for (const bad of ['dozor', ':pw', 'dozor:', 'a\nb:pw', '']) expect(create('login', bad), JSON.stringify(bad)).toBe(false);
    expect(create('password', 'no colon needed')).toBe(true);
    expect(UpdateSecretRequest.safeParse({ type: 'login', values: [{ env_id: null, value: 'nocolon' }] }).success).toBe(false);
    expect(UpdateSecretRequest.safeParse({ name: 'x' }).success).toBe(true);
    expect(parseLoginSecret('u:p')).toEqual({ username: 'u', password: 'p' });
    expect(parseLoginSecret('u')).toBeNull();
  });
});

describe('the check samples the checkers read', () => {
  it('stay plain literals under the key `samples` of checks.test.ts, with every key of the contract', () => {
    // checkers parse checks.test.ts with the TypeScript parser: spreads and computed values would throw there
    const text = readSamplesSource();
    expect(text).toMatch(/const samples: Record<string, object> = \{/);
    expect(text).not.toMatch(/\.\.\./);
  });
});

function readSamplesSource(): string {
  const source = readFileSync(new URL('./checks/checks.test.ts', import.meta.url), 'utf8');
  const start = source.indexOf('const samples');
  const end = source.indexOf('};', start);
  return source.slice(start, end + 2);
}
