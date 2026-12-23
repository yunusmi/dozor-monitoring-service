// The imports module over HTTP against the real database of a slot. URL imports fetch from a local server that a fake DNS names; the
// policy of the test allows loopback only, so every other address (metadata, private) is refused as it would be in the cloud.
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { Injectable, type INestApplication, Module } from '@nestjs/common';
import { createNetworkPolicy, type DnsQuery, nodeDialer, systemClock } from '@dozor/checkers/cloud';
import { idempotencyMac } from '@dozor/crypto/hmac';
import { parseKeyring } from '@dozor/crypto/keyring';
import { DbError } from '@dozor/database/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addMember, appDatabase, type Company, createCompany, createPerson, KEY, type Person } from '../../../test/support.ts';
import { createApi } from '../../app/bootstrap.ts';
import { type ApiDatabase, type AuthRequest, type Authenticator, FoundationError, type Member, type Principal } from '../../app/index.ts';
import { canonicalJson, requestHash, sha256, UNHASHED_VALUE } from '../../app/idempotency.ts';
import { createLogger } from '../../app/logger.ts';
import { ProbeSlots } from '../../app/probe-steps.ts';
import type { Creators } from './engine.ts';
import { FETCH_LIMITS, IMPORT_CAPS } from './limits.ts';
import { importsModule } from './module.ts';

const USER_HEADER = 'x-test-user';

@Injectable()
class HeaderAuthenticator implements Authenticator {
  readonly kind = 'session' as const;
  authenticate(request: AuthRequest): Promise<Principal | null> {
    const user = request.headers[USER_HEADER];
    if (typeof user !== 'string') return Promise.resolve(null);
    return Promise.resolve({ kind: 'user', userId: user, via: 'session', sessionId: null, source: 'web' });
  }
}

@Module({ providers: [HeaderAuthenticator], exports: [HeaderAuthenticator] })
class AuthModule {}

interface Answer {
  readonly status: number;
  readonly body: Record<string, unknown> & { error?: { code: string; field?: string; message?: string } };
}

const DNS: Record<string, readonly string[]> = { 'source.test': ['127.0.0.1'], 'meta.test': ['169.254.169.254'], 'inside.test': ['10.0.0.7'] };
const dns = {
  query: (q: DnsQuery): Promise<readonly string[]> => {
    const answer = q.type === 'A' ? DNS[q.name] : undefined;
    return answer === undefined ? Promise.reject(Object.assign(new Error('nx'), { code: 'ENOTFOUND' })) : Promise.resolve(answer);
  },
};
const tools = { dns, dialer: nodeDialer, clock: systemClock, policy: createNetworkPolicy({ addresses: { kind: 'allow_list', cidrs: ['127.0.0.0/8'] }, denyCidrs: [], ports: 'any' }), families: [4] as const };

const TOKEN = 'glsa_test_token_value_123';
const served: { path: string; headers: IncomingHttpHeaders }[] = [];
const grafanaRules = [
  { uid: 'a', title: 'Shop down', data: [{ refId: 'A', datasourceUid: 'p', model: { expr: 'probe_success{instance="https://grafana-shop.example.com/health"} == 0' } }] },
  { uid: 'b', title: 'Bookings', data: [{ refId: 'A', datasourceUid: 'p', model: { expr: 'sum(rate(bookings_total[1h])) < 1' } }] },
];

let source: Server;
let sourcePort: number;
let db: ApiDatabase;
let app: INestApplication;
let base: string;
let owner: Person;
let admin: Person;
let engineer: Person;
let limitedAdmin: Person;
let ownerB: Person;
let a: Company;
let b: Company;
let c: Company;
let ownerC: Person;
let devEnv: string;
const probes = new ProbeSlots();
/** Every line the API logged. */
const logs: string[] = [];
/** A fault the services handler throws for a service name (null: none); the real handler runs otherwise. */
let fault: (name: string) => Error | null = () => null;
/** The member each call of the services handler got (T-319: step 3 hands the member it read again). */
const handedMembers: (Member | null)[] = [];
/** What the source does before it answers `/promote/...` (step 2 of a URL import). */
let duringFetch: () => Promise<void> = () => Promise.resolve();
const faulty = (creators: Creators): Creators => ({
  ...creators,
  services: {
    create: async (ctx) => {
      handedMembers.push(ctx.member);
      const error = fault(ctx.body.name);
      if (error !== null) throw error;
      return creators.services.create(ctx);
    },
  },
});

async function call(path: string, options: { body?: unknown; user?: Person; org?: Company; key?: string } = {}): Promise<Answer> {
  const headers: Record<string, string> = {
    'x-dozor-org': (options.org ?? a).slug,
    [USER_HEADER]: (options.user ?? owner).userId,
    'idempotency-key': options.key ?? randomUUID(),
    'content-type': 'application/json',
  };
  const response = await fetch(`${base}/api/v1${path}`, { method: 'POST', headers, body: JSON.stringify(options.body ?? {}) });
  const text = await response.text();
  return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as Answer['body']) };
}

const kumaFile = (monitors: readonly Record<string, unknown>[]): string => JSON.stringify({ version: '1.23.16', monitorList: monitors, notificationList: [{ name: 'Telegram', config: '{"telegramBotToken":"123:secret"}' }] });
const httpMonitor = (name: string, url: string, interval = 60) => ({ name, type: 'http', url, method: 'GET', interval, active: true, accepted_statuscodes: ['200-299'] });
const portMonitor = (name: string, hostname: string, interval = 300) => ({ name, type: 'port', hostname, port: 443, interval, active: true });

async function servicesOf(company: Company): Promise<{ id: string; name: string }[]> {
  return db.tenant(company.orgId, async ({ models, transaction }) => (await models.Service.findAll({ attributes: ['id', 'name'], order: [['name', 'ASC']], transaction })).map((s) => ({ id: s.id, name: s.name })));
}
async function checksOf(company: Company): Promise<{ kind: string; serviceId: string; config: unknown; runFrom: string[]; minLocations: number }[]> {
  return db.tenant(company.orgId, async ({ models, transaction }) =>
    (await models.Check.findAll({ attributes: ['kind', 'serviceId', 'config', 'runFrom', 'minLocations'], transaction })).map((x) => ({ kind: x.kind, serviceId: x.serviceId, config: x.config, runFrom: [...x.runFrom], minLocations: x.minLocations })),
  );
}
async function auditOf(company: Company): Promise<{ action: string; objectType: string; diff: unknown }[]> {
  return db.tenant(company.orgId, async ({ models, transaction }) => (await models.AuditLog.findAll({ attributes: ['action', 'objectType', 'diff'], transaction })).map((r) => ({ action: r.action, objectType: r.objectType, diff: r.diff })));
}
async function confirm(company: Company, domain: string): Promise<void> {
  await db.tenant(company.orgId, ({ models, transaction, orgId }) => models.DomainVerification.create({ orgId, domain, method: 'dns', challenge: 'c'.repeat(43), verifiedAt: new Date() }, { transaction }));
}

beforeAll(async () => {
  source = createServer((req, res) => {
    served.push({ path: req.url ?? '', headers: req.headers });
    const path = req.url ?? '';
    // PagerDuty (T-319): the services list answers, the next list never does (a slow account); the source hangs before any answer.
    if (path.startsWith('/pd/') || path.startsWith('/quiet/')) {
      if (req.headers['authorization'] !== `Token token=${TOKEN}` && req.headers['authorization'] !== `Bearer ${TOKEN}`) res.writeHead(401).end();
      else if (path === '/pd/services?limit=100&offset=0') res.end(JSON.stringify({ services: [], more: false }));
      return;
    }
    if (path === '/promote/api/v1/provisioning/alert-rules') {
      // Between step 1 and step 3 of a URL import (T-319): the role of the caller changes while the source is being read.
      void duringFetch().then(
        () => res.end(JSON.stringify(grafanaRules)),
        () => res.writeHead(500).end(),
      );
      return;
    }
    if (req.headers['authorization'] !== `Bearer ${TOKEN}`) {
      res.writeHead(401).end();
      return;
    }
    if (req.url === '/api/v1/provisioning/alert-rules') res.end(JSON.stringify(grafanaRules));
    else if (req.url === '/huge/api/v1/provisioning/alert-rules') res.end('x'.repeat(FETCH_LIMITS.maxChars + 10));
    else if (req.url === '/moved/api/v1/provisioning/alert-rules') res.writeHead(302, { location: 'http://meta.test/' }).end();
    else res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => source.listen(0, '127.0.0.1', resolve));
  const address = source.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  sourcePort = address.port;

  db = appDatabase();
  [owner, admin, engineer, limitedAdmin, ownerB, ownerC] = await Promise.all([createPerson(db), createPerson(db), createPerson(db), createPerson(db), createPerson(db), createPerson(db)]);
  a = await createCompany(db, owner);
  b = await createCompany(db, ownerB);
  c = await createCompany(db, ownerC);
  devEnv = await db.tenant(a.orgId, async ({ models, transaction, orgId }) => (await models.Environment.create({ orgId, name: 'Dev', key: 'dev', oncallEnabled: false }, { transaction })).id);
  await addMember(db, a, admin, 'admin');
  await addMember(db, a, engineer, 'engineer');
  await addMember(db, a, limitedAdmin, 'admin', [devEnv]);
  // example.com is confirmed in A and B (not in C): their checks are not under the limits of unconfirmed domains (Q-06).
  await confirm(a, 'example.com');
  await confirm(b, 'example.com');
  app = await createApi({
    database: db,
    keyring: parseKeyring(KEY),
    logger: createLogger((_level, line) => {
      logs.push(line);
    }),
    probes,
    modules: [
      { name: 'imports', module: importsModule({ fetch: { tools, schemes: ['http:'], requestTimeoutMs: 3_000, maxBytes: FETCH_LIMITS.maxChars }, wrapCreators: faulty }) },
      { name: 'auth', module: AuthModule, authenticators: [HeaderAuthenticator] },
    ],
  });
  await app.listen(0, '127.0.0.1');
  base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
});

afterAll(async () => {
  await app?.close();
  await db?.close();
  source?.closeAllConnections();
  await new Promise<void>((resolve) => (source === undefined ? resolve() : source.close(() => resolve())));
});

describe('dry run then apply (file)', () => {
  const file = kumaFile([httpMonitor('Shop API', 'https://shop.example.com/health'), portMonitor('Shop DB', 'db.example.com'), { name: 'Ping', type: 'ping', hostname: 'x', active: true }]);

  it('a dry run creates nothing and says what an apply would create, judged by the rules of the owning modules', async () => {
    const before = (await auditOf(a)).length;
    const dry = await call('/imports/uptime-kuma', { body: { file } });
    expect(dry.status, JSON.stringify(dry.body)).toBe(200);
    expect(dry.body['found']).toEqual([
      { kind: 'monitor', name: 'Shop API' },
      { kind: 'monitor', name: 'Shop DB' },
      { kind: 'monitor', name: 'Ping' },
      { kind: 'notification', name: 'Telegram' },
    ]);
    expect(dry.body['mapped']).toEqual([
      { kind: 'monitor', name: 'Shop API', target: 'service' },
      { kind: 'monitor', name: 'Shop API', target: 'check:http' },
      { kind: 'monitor', name: 'Shop API', target: 'check:ssl' },
      { kind: 'monitor', name: 'Shop DB', target: 'service' },
      { kind: 'monitor', name: 'Shop DB', target: 'check:tcp' },
    ]);
    expect((dry.body['skipped'] as { name: string }[]).map((s) => s.name)).toEqual(['Ping', 'Telegram']);
    expect(await servicesOf(a)).toEqual([]);
    expect(await checksOf(a)).toEqual([]);
    expect((await auditOf(a)).length).toBe(before);
    expect(JSON.stringify(dry.body)).not.toContain('123:secret');
  });

  it('apply creates the services with production addresses and the checks (SSL of the https host too), audited per object', async () => {
    const applied = await call('/imports/uptime-kuma/apply', { body: { file } });
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    expect(applied.body['created']).toEqual({ service: 2, 'check:http': 1, 'check:ssl': 1, 'check:tcp': 1 });
    const services = await servicesOf(a);
    expect(services.map((s) => s.name)).toEqual(['Shop API', 'Shop DB']);
    const envs = await db.tenant(a.orgId, async ({ models, transaction }) => (await models.ServiceEnv.findAll({ attributes: ['envId', 'baseUrl'], order: [['baseUrl', 'ASC']], transaction })).map((e) => [e.envId, e.baseUrl]));
    expect(envs).toEqual([[a.envId, 'db.example.com:443'], [a.envId, 'https://shop.example.com']]);
    const checks = await checksOf(a);
    expect(checks.map((x) => x.kind).sort()).toEqual(['http', 'ssl', 'tcp']);
    expect(checks.every((x) => x.runFrom.join() === 'fra,hel')).toBe(true);
    // confirmed by one location (Q-20, T-428): v1 has one probe location, a quorum of 2 would never confirm a cloud failure
    expect(checks.map((x) => [x.kind, x.minLocations]).sort()).toEqual([['http', 1], ['ssl', 1], ['tcp', 1]]);
    const audit = await auditOf(a);
    expect(audit.filter((r) => r.action === 'imports.apply').map((r) => r.objectType).sort()).toEqual(['check', 'check', 'import', 'service', 'service']);
    expect(audit.filter((r) => r.action === 'checks.sslAuto')).toHaveLength(1);
    expect(JSON.stringify(audit)).not.toContain('123:secret');
  });

  it('a replay with the same key answers the same and creates nothing; a new apply skips the services that exist', async () => {
    const key = randomUUID();
    const other = kumaFile([portMonitor('Replay', 'replay.example.com')]);
    const first = await call('/imports/uptime-kuma/apply', { body: { file: other }, key });
    const again = await call('/imports/uptime-kuma/apply', { body: { file: other }, key });
    expect(first.status).toBe(200);
    expect(again.body).toEqual(first.body);
    expect((await servicesOf(a)).filter((s) => s.name === 'Replay')).toHaveLength(1);
    const repeat = await call('/imports/uptime-kuma/apply', { body: { file: other } });
    expect(repeat.body['created']).toEqual({});
    expect(repeat.body['skipped']).toContainEqual({ kind: 'monitor', name: 'Replay', reason: 'a service with this name exists' });
    expect((await servicesOf(a)).filter((s) => s.name === 'Replay')).toHaveLength(1);
  });
});

describe('who may import', () => {
  const file = kumaFile([portMonitor('Rights', 'rights.example.com')]);

  it('admins and owners only; an engineer and an admin limited to some environments are refused, nothing is created', async () => {
    expect((await call('/imports/uptime-kuma', { body: { file }, user: engineer })).body.error?.code).toBe('forbidden');
    expect((await call('/imports/uptime-kuma/apply', { body: { file }, user: engineer })).body.error?.code).toBe('forbidden');
    expect((await call('/imports/uptime-kuma/apply', { body: { file }, user: limitedAdmin })).body.error?.code).toBe('env_scope_denied');
    expect((await servicesOf(a)).some((s) => s.name === 'Rights')).toBe(false);
    const byAdmin = await call('/imports/uptime-kuma/apply', { body: { file }, user: admin });
    expect(byAdmin.body['created']).toEqual({ service: 1, 'check:tcp': 1 });
  });

  it('a company is its own: B imports the same names, A is untouched, and a member of A cannot import into B', async () => {
    const beforeA = await servicesOf(a);
    const file2 = kumaFile([portMonitor('Shop DB', 'db.example.com')]);
    const inB = await call('/imports/uptime-kuma/apply', { body: { file: file2 }, user: ownerB, org: b });
    expect(inB.body['created']).toEqual({ service: 1, 'check:tcp': 1 });
    expect(await servicesOf(a)).toEqual(beforeA);
    expect((await servicesOf(b)).map((s) => s.name)).toEqual(['Shop DB']);
    const intruder = await call('/imports/uptime-kuma/apply', { body: { file: file2 }, user: owner, org: b });
    expect(intruder.status).toBe(404);
  });
});

describe('limits', () => {
  it('Q-06 in a company without confirmed domains: an interval below 5 min and the 21st check are skipped, the dry run says so first', async () => {
    const monitors = [portMonitor('fast', 'fast.example.net', 60), ...Array.from({ length: 22 }, (_, i) => portMonitor(`m${String(i)}`, `m${String(i)}.example.net`))];
    const file = kumaFile(monitors);
    const dry = await call('/imports/uptime-kuma', { body: { file }, user: ownerC, org: c });
    expect(dry.status, JSON.stringify(dry.body)).toBe(200);
    const applied = await call('/imports/uptime-kuma/apply', { body: { file }, user: ownerC, org: c });
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    expect(applied.body['created']).toEqual({ service: 20, 'check:tcp': 20 });
    const skipped = applied.body['skipped'] as { name: string; reason: string }[];
    expect(skipped.filter((s) => s.name !== 'Telegram').map((s) => s.name)).toEqual(['fast', 'm20', 'm21']);
    expect((dry.body['skipped'] as unknown[]).length).toBe(skipped.length);
    expect((await servicesOf(c)).length).toBe(20);
  });

  it('file limits: too deep, YAML, another export, too many objects, too large a body; the content is never echoed', async () => {
    const deep = await call('/imports/uptime-kuma', { body: { file: `${'['.repeat(100)}"SECRET-x"${']'.repeat(100)}` } });
    expect(deep.status).toBe(400);
    expect(deep.body.error).toMatchObject({ code: 'validation_failed', field: 'body.file' });
    expect(JSON.stringify(deep.body)).not.toContain('SECRET');
    expect((await call('/imports/prometheus', { body: { file: 'groups:\n  - name: SECRET' } })).body.error).toMatchObject({ code: 'unsupported', field: 'body.file' });
    expect((await call('/imports/pagerduty', { body: { file: '{"monitorList":[]}' } })).body.error).toMatchObject({ code: 'validation_failed', field: 'body.file' });
    const many = JSON.stringify({ monitorList: Array.from({ length: 501 }, () => ({ type: 'ping' })) });
    expect((await call('/imports/uptime-kuma', { body: { file: many } })).body.error).toMatchObject({ code: 'limit_reached', field: 'body.file' });
    const big = await call('/imports/uptime-kuma', { body: { file: 'x'.repeat(1024 * 1024 + 10) } });
    expect(big.status).toBe(413);
    expect((await call('/imports/uptime-kuma', { body: { file: '{}', token: 'x' } })).body.error).toMatchObject({ code: 'validation_failed', field: 'body.token' });
    expect((await call('/imports/uptime-kuma', { body: {} })).status).toBe(400);
  });
});

describe('URL imports: fetched outside the transaction, SSRF-safe', () => {
  const url = (path = ''): string => `http://source.test:${String(sourcePort)}${path}`;

  it('Grafana: dry run and apply read the alert rules with the token; the token is stored and logged nowhere', async () => {
    const before = served.length;
    const dry = await call('/imports/grafana', { body: { url: url(), token: TOKEN } });
    expect(dry.status, JSON.stringify(dry.body)).toBe(200);
    expect(dry.body['found']).toEqual([{ kind: 'alert_rule', name: 'Shop down' }, { kind: 'alert_rule', name: 'Bookings' }]);
    expect(dry.body['skipped']).toEqual([{ kind: 'alert_rule', name: 'Bookings', reason: 'custom PromQL: keep it in Grafana' }]);
    expect((await servicesOf(a)).some((s) => s.name === 'grafana-shop.example.com')).toBe(false);
    const applied = await call('/imports/grafana/apply', { body: { url: url(), token: TOKEN } });
    expect(applied.body['created']).toEqual({ service: 1, 'check:http': 1, 'check:ssl': 1 });
    expect((await servicesOf(a)).some((s) => s.name === 'grafana-shop.example.com')).toBe(true);
    expect(served.slice(before).map((s) => s.headers['authorization'])).toEqual([`Bearer ${TOKEN}`, `Bearer ${TOKEN}`]);
    const audit = await auditOf(a);
    expect(audit.find((r) => r.action === 'imports.fetch')?.diff).toMatchObject({ after: { source: 'grafana', host: `source.test:${String(sourcePort)}` } });
    expect(JSON.stringify(audit)).not.toContain(TOKEN);
    const keys = await db.tenant(a.orgId, async ({ models, transaction }) => JSON.stringify(await models.IdempotencyKey.findAll({ transaction })));
    expect(keys).not.toContain(TOKEN);
  });

  it('a refused address and an unknown name are one answer, and nothing is fetched; no redirect is followed', async () => {
    const before = served.length;
    for (const host of ['meta.test', 'inside.test', 'nowhere.test', '169.254.169.254', '10.0.0.7']) {
      const answer = await call('/imports/grafana', { body: { url: `http://${host}/`, token: TOKEN } });
      expect(answer.status, host).toBe(422);
      expect(answer.body.error).toEqual({ code: 'target_blocked', message: 'the address cannot be reached from Dozor', field: 'body.url' });
    }
    expect(served.length).toBe(before);
    expect((await call('/imports/grafana', { body: { url: url('/moved'), token: TOKEN } })).body.error).toMatchObject({ code: 'validation_failed', field: 'body.url' });
    expect(served.slice(before).map((s) => s.path)).toEqual(['/moved/api/v1/provisioning/alert-rules']);
  });

  it('a wrong token, too large an answer, a source without a URL form and PagerDuty without a key are refused', async () => {
    expect((await call('/imports/grafana', { body: { url: url(), token: 'wrong' } })).body.error).toMatchObject({ code: 'validation_failed', field: 'body.token' });
    expect((await call('/imports/grafana', { body: { url: url('/huge'), token: TOKEN } })).body.error).toMatchObject({ code: 'payload_too_large', field: 'body.url' });
    expect((await call('/imports/uptime-kuma', { body: { url: url() } })).body.error).toMatchObject({ code: 'unsupported', field: 'body.url' });
    expect((await call('/imports/pagerduty', { body: { url: url() } })).body.error).toMatchObject({ code: 'validation_failed', field: 'body.token' });
    expect((await call('/imports/grafana/apply', { body: { url: url(), token: TOKEN }, user: engineer })).body.error?.code).toBe('forbidden');
  });

  it('a token that is not printable ASCII is refused at body.token before any fetch (it could not be sent in a header)', async () => {
    const before = served.length;
    for (const token of ['токен', 'tök€n', 'tokén', 'two words', 'line\nbreak']) {
      const answer = await call('/imports/grafana', { body: { url: url(), token } });
      expect(answer.status, JSON.stringify(token)).toBe(400);
      expect(answer.body.error).toEqual({ code: 'validation_failed', message: 'the token may hold printable ASCII characters only', field: 'body.token' });
    }
    // NUL is refused already by the contract (clean text).
    expect((await call('/imports/grafana', { body: { url: url(), token: `${TOKEN}\u0000` } })).body.error).toMatchObject({ code: 'validation_failed', field: 'body.token' });
    expect(served.length).toBe(before);
  });

  it('the Idempotency-Key request hash holds no token: a refused token leaves no key, another token replays the stored answer', async () => {
    const key = randomUUID();
    const body = (token: string) => ({ body: { url: url(), token }, key });
    const before = served.length;
    const refused = await call('/imports/grafana/apply', body('wrong-token-1'));
    expect(refused.body.error).toMatchObject({ code: 'validation_failed', field: 'body.token' });
    // The refusal rolled back (the key was abandoned): the same key with the right token runs and fetches.
    const applied = await call('/imports/grafana/apply', body(TOKEN));
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    expect(served.length).toBe(before + 2);
    // Another token, the same key and request: the stored answer, no fetch, nothing new.
    const services = await servicesOf(a);
    const replay = await call('/imports/grafana/apply', body('another-token-2'));
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(applied.body);
    expect(served.length).toBe(before + 2);
    expect(await servicesOf(a)).toEqual(services);
    // Whether a token was sent is part of the request: without one it is another request.
    expect((await call('/imports/grafana/apply', { body: { url: url() }, key })).body.error?.code).toBe('idempotency_conflict');
    // The stored hash is the keyed MAC (T-173) of the body with the marker: it equals no hash, keyed or bare, of a body with any token.
    const row = await db.tenant(a.orgId, async ({ models, transaction }) => models.IdempotencyKey.findOne({ where: { keyHash: sha256(key) }, transaction }));
    const hash = (token: string): Buffer => requestHash(parseKeyring(KEY), 'imports.apply', { params: { source: 'grafana' }, query: {}, body: { url: url(), token } }).stored;
    const stored = row?.requestHash;
    expect(stored?.equals(hash(UNHASHED_VALUE))).toBe(true);
    expect(stored?.equals(sha256(canonicalJson({ endpoint: 'imports.apply', params: { source: 'grafana' }, query: {}, body: { url: url(), token: UNHASHED_VALUE } })))).toBe(false);
    for (const token of [TOKEN, 'wrong-token-1', 'another-token-2']) {
      const plain = sha256(canonicalJson({ endpoint: 'imports.apply', params: { source: 'grafana' }, query: {}, body: { url: url(), token } }));
      expect(stored?.equals(plain)).toBe(false);
      // requestHash would replace the token again: the MAC of the canonical text WITH the token, as a keyed search would try it.
      expect(stored?.equals(idempotencyMac(parseKeyring(KEY), canonicalJson({ endpoint: 'imports.apply', params: { source: 'grafana' }, query: {}, body: { url: url(), token } })))).toBe(false);
    }
  });

  it('a source that answered and then ran out of time is a slow source (503), one that never answered is target_blocked', async () => {
    // PagerDuty: the services list answers, the escalation policies never do (a request over its time-out of 3 s in this test).
    const slow = await call('/imports/pagerduty', { body: { url: url('/pd'), token: TOKEN } });
    expect(slow.status, JSON.stringify(slow.body)).toBe(503);
    expect(slow.body.error).toEqual({ code: 'unavailable', message: 'the source answered too slowly: try again later, or import its export file', field: 'body.url' });
    expect(served.at(-1)?.path).toBe('/pd/escalation_policies?limit=100&offset=0');
    const silent = await call('/imports/grafana', { body: { url: url('/quiet'), token: TOKEN } });
    expect(silent.status).toBe(422);
    expect(silent.body.error).toEqual({ code: 'target_blocked', message: 'the address cannot be reached from Dozor', field: 'body.url' });
  });

  it('step 3 hands the create handlers the member read again, not the one of step 1', async () => {
    const setRole = (role: 'owner' | 'admin') =>
      db.tenant(a.orgId, ({ models, transaction }) => models.Membership.update({ role }, { where: { userId: admin.userId }, transaction }));
    handedMembers.length = 0;
    duringFetch = () => setRole('owner').then(() => undefined);
    try {
      const dry = await call('/imports/grafana', { body: { url: url('/promote'), token: TOKEN }, user: admin });
      expect(dry.status, JSON.stringify(dry.body)).toBe(200);
    } finally {
      duringFetch = () => Promise.resolve();
      await setRole('admin');
    }
    expect(handedMembers.map((m) => [m?.userId, m?.role])).toEqual([[admin.userId, 'owner']]);
    // An uploaded file: the member of the request.
    handedMembers.length = 0;
    expect((await call('/imports/uptime-kuma', { body: { file: kumaFile([portMonitor('Member', 'member.example.com')]) }, user: admin })).status).toBe(200);
    expect(handedMembers.map((m) => [m?.userId, m?.role])).toEqual([[admin.userId, 'admin']]);
  });
});

describe('one import of a company at a time; a failure in the middle leaves nothing', () => {
  const file = kumaFile([portMonitor('Slot 1', 'slot1.example.com'), portMonitor('Slot 2', 'slot2.example.com')]);

  it('a running import of the company refuses another one (file or URL) with 429; other companies go on; the slot is freed', async () => {
    const held = probes.acquire(IMPORT_CAPS, a.orgId, 'another-caller');
    try {
      const before = served.length;
      const busy = await call('/imports/uptime-kuma/apply', { body: { file } });
      expect(busy.status).toBe(429);
      expect(busy.body.error).toMatchObject({ code: 'rate_limited', message: 'another import is running, try again when it ends' });
      expect((await call('/imports/uptime-kuma', { body: { file } })).status).toBe(429);
      expect((await call('/imports/grafana', { body: { url: `http://source.test:${String(sourcePort)}`, token: TOKEN } })).body.error).toMatchObject({ code: 'rate_limited', message: 'another import is running, try again when it ends' });
      expect(served.length).toBe(before);
      expect((await servicesOf(a)).some((s) => s.name.startsWith('Slot'))).toBe(false);
      expect((await call('/imports/uptime-kuma', { body: { file }, user: ownerB, org: b })).status).toBe(200);
    } finally {
      held.release();
    }
    expect(probes.running(IMPORT_CAPS.name)).toBe(0);
    expect((await call('/imports/uptime-kuma', { body: { file } })).status).toBe(200);
    expect(probes.running(IMPORT_CAPS.name)).toBe(0);
  });

  it('the process runs at most four imports at once', async () => {
    const held = Array.from({ length: IMPORT_CAPS.perProcess }, () => probes.acquire(IMPORT_CAPS, randomUUID(), randomUUID()));
    try {
      expect((await call('/imports/uptime-kuma', { body: { file }, user: ownerB, org: b })).status).toBe(429);
    } finally {
      for (const lease of held) lease.release();
    }
    expect((await call('/imports/uptime-kuma', { body: { file }, user: ownerB, org: b })).status).toBe(200);
  });

  it('a service name taken by a concurrent import (unique index) is a skip of that service, not a failure of the import', async () => {
    fault = (name) => (name === 'Slot 1' ? new DbError('unique_violation', { constraint: 'services_name_key', sqlState: '23505' }) : null);
    try {
      const applied = await call('/imports/uptime-kuma/apply', { body: { file } });
      expect(applied.status, JSON.stringify(applied.body)).toBe(200);
      expect(applied.body['created']).toEqual({ service: 1, 'check:tcp': 1 });
      expect(applied.body['skipped']).toContainEqual({ kind: 'monitor', name: 'Slot 1', reason: 'a service with this name exists' });
      expect((await servicesOf(a)).filter((s) => s.name.startsWith('Slot')).map((s) => s.name)).toEqual(['Slot 2']);
    } finally {
      fault = () => null;
    }
  });

  it('any other error in the second service fails the request and rolls the whole apply back', async () => {
    const rollback = kumaFile([portMonitor('Rollback 1', 'rb1.example.com'), portMonitor('Rollback 2', 'rb2.example.com'), portMonitor('Rollback 3', 'rb3.example.com')]);
    const servicesBefore = await servicesOf(a);
    const checksBefore = (await checksOf(a)).length;
    const auditBefore = (await auditOf(a)).length;
    // A fault of the code (500) and a database refusal that is not the name race (the foundation maps it to 409): both fail as a whole.
    const faults: [Error, number][] = [
      [new FoundationError('injected fault'), 500],
      [new DbError('unique_violation', { constraint: 'checks_other_key', sqlState: '23505' }), 409],
    ];
    for (const [error, status] of faults) {
      fault = (name) => (name === 'Rollback 2' ? error : null);
      try {
        const failed = await call('/imports/uptime-kuma/apply', { body: { file: rollback } });
        expect(failed.status).toBe(status);
        expect(JSON.stringify(failed.body)).not.toContain('injected');
      } finally {
        fault = () => null;
      }
      expect(await servicesOf(a)).toEqual(servicesBefore);
      expect((await checksOf(a)).length).toBe(checksBefore);
      expect((await auditOf(a)).length).toBe(auditBefore);
    }
  });
});

describe('PagerDuty on-call', () => {
  it('services, a schedule of members matched by e-mail and a policy bound to the service; unknown people are skipped', async () => {
    const layer = { rotation_virtual_start: '2030-01-07T09:00:00Z', rotation_turn_length_seconds: 604_800, restrictions: [] };
    const exported = {
      users: [{ id: 'U1', email: owner.email.toUpperCase() }, { id: 'U2', email: admin.email }, { id: 'U3', email: 'stranger@example.invalid' }],
      services: [{ id: 'S1', name: 'PD Checkout', escalation_policy: { id: 'P1' } }],
      schedules: [
        { id: 'SC1', name: 'PD Backend', time_zone: 'UTC', schedule_layers: [{ ...layer, users: [{ user: { id: 'U1' } }, { user: { id: 'U2' } }] }] },
        { id: 'SC2', name: 'PD Strangers', time_zone: 'UTC', schedule_layers: [{ ...layer, users: [{ user: { id: 'U3' } }] }] },
      ],
      escalation_policies: [
        { id: 'P1', name: 'PD Default', num_loops: 1, escalation_rules: [{ escalation_delay_in_minutes: 10, targets: [{ id: 'SC1', type: 'schedule_reference' }] }, { escalation_delay_in_minutes: 15, targets: [{ id: 'U2', type: 'user_reference' }] }] },
        { id: 'P2', name: 'PD Orphan', escalation_rules: [{ escalation_delay_in_minutes: 10, targets: [{ id: 'SC2', type: 'schedule_reference' }] }] },
      ],
    };
    const applied = await call('/imports/pagerduty/apply', { body: { file: JSON.stringify(exported) } });
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    expect(applied.body['created']).toEqual({ service: 1, schedule: 1, escalation_policy: 1 });
    const skipped = applied.body['skipped'] as { name: string; reason: string }[];
    expect(skipped.map((s) => s.name)).toEqual(['PD Strangers', 'PD Orphan']);
    expect(skipped[0]?.reason).toBe('1 person is not members of the company (matched by e-mail)');
    expect(JSON.stringify(applied.body)).not.toContain('stranger@');
    // The on-call tables have no models in ApiModels (oncall/store.ts): read them as that store does.
    const rows = await db.tenant(a.orgId, async ({ query }) => ({
      layers: await query('SELECT members, rotation_days FROM schedule_layers'),
      bindings: await query('SELECT service_id FROM policy_bindings'),
    }));
    expect(rows.layers).toEqual([{ members: [owner.userId, admin.userId], rotation_days: 7 }]);
    const service = (await servicesOf(a)).find((s) => s.name === 'PD Checkout');
    expect(rows.bindings).toEqual([{ service_id: service?.id }]);

    // The same export once more: nothing is duplicated, every object that exists is a skip with its reason.
    const again = await call('/imports/pagerduty/apply', { body: { file: JSON.stringify(exported) } });
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(again.body['created']).toEqual({});
    expect(again.body['skipped']).toEqual([
      { kind: 'service', name: 'PD Checkout', reason: 'a service with this name exists' },
      { kind: 'schedule', name: 'PD Backend', reason: 'the company already has a schedule with this name' },
      { kind: 'schedule', name: 'PD Strangers', reason: '1 person is not members of the company (matched by e-mail)' },
      { kind: 'escalation_policy', name: 'PD Default', reason: 'the company already has an escalation policy with this name' },
      { kind: 'escalation_policy', name: 'PD Orphan', reason: 'a step names a schedule that was not imported or a person who is not a member' },
    ]);
    const counts = await db.tenant(a.orgId, async ({ query }) => ({
      schedules: await query('SELECT name FROM schedules'),
      policies: await query('SELECT name FROM escalation_policies'),
      bindings: await query('SELECT service_id FROM policy_bindings'),
    }));
    expect(counts).toEqual({ schedules: [{ name: 'PD Backend' }], policies: [{ name: 'PD Default' }], bindings: [{ service_id: service?.id }] });
  });

  it('a policy of a service that existed before is created without that binding, which is listed as skipped', async () => {
    const exported = {
      users: [{ id: 'U2', email: admin.email }],
      services: [{ id: 'S1', name: 'PD Checkout', escalation_policy: { id: 'P3' } }],
      escalation_policies: [{ id: 'P3', name: 'PD Second', escalation_rules: [{ escalation_delay_in_minutes: 5, targets: [{ id: 'U2', type: 'user_reference' }] }] }],
    };
    const applied = await call('/imports/pagerduty/apply', { body: { file: JSON.stringify(exported) } });
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    expect(applied.body['created']).toEqual({ escalation_policy: 1 });
    expect(applied.body['skipped']).toEqual([
      { kind: 'service', name: 'PD Checkout', reason: 'a service with this name exists' },
      { kind: 'binding', name: 'PD Second → PD Checkout', reason: 'the service was not created by this import: bind it to the policy by hand' },
    ]);
    const bindings = await db.tenant(a.orgId, async ({ query }) => query('SELECT count(*)::int AS n FROM policy_bindings'));
    expect(bindings).toEqual([{ n: 1 }]);
  });
});

describe('logs', () => {
  it('the API logged lines during these tests, and none holds a token', () => {
    expect(logs.length).toBeGreaterThan(0);
    const all = logs.join('\n');
    expect(all).not.toContain(TOKEN);
    expect(all).not.toContain('glsa_');
    expect(all).not.toContain('токен');
  });
});
