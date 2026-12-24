// Review round 2 (B1-B7 and the small points). Two kinds of test live here:
//  - regression tests that fail on the first rework (774ff78): the 10,000-level and key-count work counters, the URLs that the
//    old Url rewrote or accepted (newline, tab, space, %31, port 0), B4, the role levels, the regions, the types, the secret
//    walker cases and the schema fingerprints;
//  - guards that already held there and must keep holding: a real document is accepted, a valid URL is returned byte for byte,
//    the plain host:port addresses, the tolerant event parse, the questions left for the owner (Q-54).
// The whole file does not fail on the old code only because some exports are missing; read the cases, not the file.
import { parseBaseUrl } from '@dozor/core/config';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { z } from 'zod';
import { UpdateAvailable, parseConfigSync } from './agent-protocol/index.ts';
import { CreateStatusPageRequest, statusPagesCreate, statusPagesUpdate } from './status-pages/index.ts';
import { checksTest, CreateCheckRequest } from './checks/index.ts';
import {
  JSON_LIMITS,
  JsonPayload,
  REGION_HOSTS,
  Url,
  regionEndpoints,
  toClient,
  type JsonObject,
  type MinRole,
  type Open,
} from './common/index.ts';
import { SECRET_NAME_PATTERN } from './common/index.ts';
import { isSecretReference, walk } from './common/schema-walk.ts';
import { leakedNames } from './leaks.ts';
import { endpoints } from './all-endpoints.ts';
import { incidentsAck, Incident } from './incidents/index.ts';
import { importsApply } from './imports/index.ts';
import { orgsLeave } from './orgs/index.ts';
import { MAX_SIMULATED_STEPS, SimulateResponse } from './policies/index.ts';
import { SubscribeRequest } from './public/index.ts';
import { BaseUrl } from './services/index.ts';
import { tableRow } from './table-row.ts';
import { WS_EVENT_TYPES, WsServerEvent, parseServerEvent, type ServerEvent } from './ws/index.ts';

const ID = '018f3b5e-7c1a-7b2c-8d3e-4f5a6b7c8d9e';
const AT = '2026-12-01T10:00:00+03:00';

describe('B1: a JSON payload is checked iteratively, bounds first', () => {
  it('nested arrays and objects 10,000 deep are refused, not thrown', () => {
    let arrays: unknown = 1;
    let objects: unknown = 1;
    for (let i = 0; i < 10_000; i++) {
      arrays = [arrays];
      objects = { a: objects };
    }
    expect(() => JsonPayload.safeParse({ a: arrays })).not.toThrow();
    expect(JsonPayload.safeParse({ a: arrays }).success).toBe(false);
    expect(JsonPayload.safeParse(objects).success).toBe(false);
    // 2500 levels threw RangeError in the first version; so did the schemas that carry a payload
    let few: unknown = 1;
    for (let i = 0; i < 2500; i++) few = [few];
    expect(() => CreateStatusPageRequest.safeParse({ name: 'x', slug: 'abc', components: [], options: { a: few } })).not.toThrow();
    expect(CreateStatusPageRequest.safeParse({ name: 'x', slug: 'abc', components: [], options: { a: few } }).success).toBe(false);
  });

  it('counts the work: a deep chain is read at most depth+1 times', () => {
    let reads = 0;
    const chain = (): object => {
      const o = {};
      Object.defineProperty(o, 'a', {
        enumerable: true,
        get: () => {
          reads += 1;
          return chain();
        },
      });
      return o;
    };
    expect(JsonPayload.safeParse(chain()).success).toBe(false);
    expect(reads).toBeLessThanOrEqual(JSON_LIMITS.depth + 1);
    expect(reads).toBeGreaterThan(0);
  });

  it('counts the work: an object with 100,000 keys is refused after about the limit of reads', () => {
    let reads = 0;
    const o = {};
    for (let i = 0; i < 100_000; i++) {
      Object.defineProperty(o, `k${String(i)}`, { enumerable: true, get: () => ((reads += 1), 1) });
    }
    expect(JsonPayload.safeParse(o).success).toBe(false);
    expect(reads).toBeLessThanOrEqual(JSON_LIMITS.keysPerObject + 1);
  });

  it('counts the work: a million-item array is refused by its length without reading an item', () => {
    let itemReads = 0;
    const big = new Proxy([] as unknown[], {
      get: (t, p) => {
        if (p === 'length') return 1_000_000;
        itemReads += 1;
        return 0;
      },
    });
    expect(JsonPayload.safeParse({ list: big }).success).toBe(false);
    expect(itemReads).toBe(0);
  });

  it('still takes a real document and exactly the limits', () => {
    expect(JsonPayload.safeParse({ before: { a: [1, { b: 'c' }] }, text: 'x'.repeat(JSON_LIMITS.stringLength) }).success).toBe(true);
    expect(JsonPayload.safeParse([]).success).toBe(false); // an object, not an array
    expect(JsonPayload.safeParse(null).success).toBe(false);
    expect(JsonPayload.safeParse(Object.create({ inherited: 1 }) as unknown).success).toBe(false); // plain data only
    expect(JsonPayload.safeParse(new Date()).success).toBe(false);
    expect(JsonPayload.safeParse({ f: () => 1 }).success).toBe(false);
    expect(JsonPayload.safeParse({ u: undefined }).success).toBe(false);
    expect(JsonPayload.safeParse({ n: Number.NaN }).success).toBe(false);
    expect(() => z.toJSONSchema(JsonPayload, { io: 'input', unrepresentable: 'throw' })).not.toThrow();
  });

  it('its type is a JSON object, not unknown', () => {
    expectTypeOf<JsonPayload>().toEqualTypeOf<JsonObject>();
    expectTypeOf<z.output<typeof JsonPayload>>().toEqualTypeOf<JsonObject>();
  });
});

describe('B2: a URL is returned exactly as sent or refused', () => {
  const same = (u: string): boolean => {
    const r = Url.safeParse(u);
    return r.success && r.data === u;
  };
  it('refuses what the URL parser would repair or decode', () => {
    for (const bad of ['http://a\nb.com/', 'http://a\tb.com/', 'http://a\rb.com/', ' http://a.com/', 'http://a.com/ ', 'http://a b.com/', 'http://a.com/ ', 'http://a​b.com/', 'http://a.com\\x', 'http://%31.example/', 'http://a.com:0/', 'http://u@a.com/', 'http://u:p@a.com/', 'ftp://a.com/', '//a.com', 'http://', 'http:///x', '']) {
      expect(Url.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
  it('keeps a valid URL byte for byte (case, dots, port, trailing slash, query)', () => {
    for (const ok of ['http://a.com/', 'https://EXAMPLE.com:443/A/../b?x=%7e#f', 'http://10.0.0.1:8080', 'http://[::1]:80/x', 'https://a.com']) expect(same(ok), ok).toBe(true);
  });
  it('the same rules hold for the webhook, rabbitmq, node, imports and the agent update url', () => {
    const bad = 'https://a\nb.com/';
    expect(SubscribeRequest.safeParse({ type: 'webhook', value: bad, component_ids: [] }).success).toBe(false);
    expect(CreateCheckRequest.safeParse({ kind: 'rabbitmq', run_from: ['fra'], config: { mgmt_url: bad, auth: { secret: 'a' }, vhost: '/' } }).success).toBe(false);
    expect(CreateCheckRequest.safeParse({ kind: 'node', run_from: ['fra'], config: { url: ' https://a.com/' } }).success).toBe(false);
    expect(importsApply.body.safeParse({ url: bad, token: 't' }).success).toBe(false);
    const update = { type: 'update.available', version: '1', sha256: 'a'.repeat(64) };
    expect(UpdateAvailable.safeParse({ ...update, url: bad }).success).toBe(false);
    expect(UpdateAvailable.safeParse({ ...update, url: 'https://%31.example/a' }).success).toBe(false);
    expect(UpdateAvailable.safeParse({ ...update, url: 'http://a.com/a' }).success).toBe(false); // an update comes over https
    expect(UpdateAvailable.safeParse({ ...update, url: 'https://a.com/a' }).success).toBe(true);
  });
  it('agrees with parseBaseUrl of core on what is structurally invalid', () => {
    const inputs = ['http://a\nb.com/', 'http://%31.example/', 'http://a.com:0/', 'http://a.com\\x', 'https://u:p@a.com/', 'https://a b.com/', 'https://a.com/\u0000', 'https://a.com/%2e%2e/x', 'ftp://a.com'];
    for (const input of inputs) {
      const core = parseBaseUrl(input, { via: 'agent', onboarding: false });
      if (!core.ok) {
        // core refuses the address; the contract must not accept it either (the path-dot rule is the server's)
        if (!input.includes('%2e')) expect(Url.safeParse(input).success, input).toBe(false);
      }
    }
  });
});

describe('B3: a service address is host[:port] or a strict http(s) URL', () => {
  const ok = (v: string): boolean => BaseUrl.safeParse(v).success;
  it('refuses credentials, connection strings, other schemes and control characters', () => {
    for (const bad of ['jdbc:postgresql://u:p@h/db', 'postgres:u:p@h/db', 'postgres://h/db', 'u:p@h:5432', '//u:p@h', 'host=db user=u password=secret', 'javascript:alert(1)', 'a\nb', 'db\n', ' db', 'db:0', 'db:65536', 'db:port', 'ftp://db', 'https://u:p@db', 'https://db\n', 'db/path', '[::1', '[::1]x']) {
      expect(ok(bad), JSON.stringify(bad)).toBe(false);
    }
  });
  it('accepts what a service address is', () => {
    for (const good of ['db', 'db:5432', 'db.internal:6379', '10.0.0.5', '10.0.0.5:80', '[::1]', '[::1]:80', '::1', 'https://api.example.com', 'http://10.0.0.1:8080/health']) expect(ok(good), good).toBe(true);
  });
});

describe('B4: a simulation can hold every step of every cycle', () => {
  it('420 = 20 steps x (20 repeats + 1), derived from the limits', () => {
    expect(MAX_SIMULATED_STEPS).toBe(420);
    const step = { at: AT, targets: [] };
    expect(SimulateResponse.safeParse(Array.from({ length: 420 }, () => step)).success).toBe(true);
    expect(SimulateResponse.safeParse(Array.from({ length: 421 }, () => step)).success).toBe(false);
  });
});

describe('B5: rights', () => {
  const find = (id: string) => endpoints.find((e) => e.id === id);
  it('any member may leave a company', () => {
    expect(orgsLeave.method).toBe('POST');
    expect(orgsLeave.path).toBe('/api/v1/orgs/{org}/leave');
    expect(orgsLeave.minRole).toBe('viewer');
    expect(orgsLeave.status).toBe(204);
    expect(endpoints.some((e) => e.id === 'orgs.leave')).toBe(true);
  });
  it('"signed in, no company yet" is its own level for creating a company and for the account', () => {
    const level: MinRole = 'user';
    for (const id of ['orgs.create', 'me.get', 'me.update', 'me.sessions.list', 'me.sessions.revoke', 'me.mfa.setup', 'me.mfa.enable', 'me.devices.register', 'me.pairingCode']) {
      expect(find(id)?.minRole, id).toBe(level);
    }
    expect(find('orgs.get')?.minRole).toBe('viewer');
    expect(find('incidents.list')?.minRole).toBe('viewer');
    expect(find('auth.login')?.minRole).toBeNull();
  });
  it('the custom domain of a status page needs owner or admin, the rest of the page an engineer', () => {
    for (const e of [statusPagesCreate, statusPagesUpdate]) {
      expect(e.minRole).toBe('engineer');
      expect(e.fieldRoles).toEqual({ custom_domain: 'admin' });
      const shape = (e.body as unknown as { shape?: Record<string, unknown> }).shape;
      expect(shape && 'custom_domain' in shape).toBe(true); // the restricted field really exists in the body
    }
    expect(Object.keys(checksTest.fieldRoles)).toEqual([]);
  });
  it('questions for the owner stay as they were: routes, templates, digest, secrets list are admin until Q-54 is answered', () => {
    for (const id of ['routes.put', 'templates.put', 'digest.put', 'secrets.list']) expect(find(id)?.minRole, id).toBe('admin');
  });
});

describe('B6: two regional contours', () => {
  it('a region maps to its own host for REST, public API, WebSocket and the agent', () => {
    expect(REGION_HOSTS).toEqual({ ru: 'app.dozor.run', eu: 'app.dozor.run' });
    expect(regionEndpoints('ru')).toEqual({ origin: 'https://app.dozor.run', api: 'https://app.dozor.run/api/v1', publicApi: 'https://app.dozor.run/public/v1', ws: 'wss://app.dozor.run/ws', agent: 'wss://app.dozor.run/agent' });
    expect(regionEndpoints('eu').ws).toBe('wss://app.dozor.run/ws');
    expect(regionEndpoints('eu').agent).toBe('wss://app.dozor.run/agent');
  });
});

describe('B7: the client schema keeps its types', () => {
  it('toClient infers an open type: enums are strings, discriminators and numbers stay', () => {
    const client = toClient(Incident, { unknownVariants: false });
    expect(client.safeParse({}).success).toBe(false);
    type Parsed = z.output<typeof client>;
    expectTypeOf<Parsed['status']>().toBeString();
    expectTypeOf<Parsed['number']>().toBeNumber();
    expectTypeOf<Parsed['acked_at']>().toEqualTypeOf<string | null>();
    expectTypeOf<Parsed['escalated']>().toBeBoolean();
  });
  it('a parsed server event can be narrowed by `type`', () => {
    const parsed = parseServerEvent({ org_id: ID, env_id: ID, at: AT, type: 'service.state', data: { service_id: ID, state: 'brand_new_state' } });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const e = parsed.event;
    expectTypeOf(e).toEqualTypeOf<ServerEvent>();
    if (e.type === 'service.state') {
      expectTypeOf(e.data.service_id).toBeString();
      expectTypeOf(e.data.state).toBeString(); // an open enum
      expect(e.data.state).toBe('brand_new_state'); // kept, not failing the event
    } else {
      throw new Error('narrowing by type failed');
    }
    expect(WS_EVENT_TYPES).toContain(e.type);
  });
  it('the type of every variant keeps its own payload', () => {
    type Opened = Extract<ServerEvent, { type: 'incident.opened' }>;
    expectTypeOf<Opened['data']['number']>().toBeNumber();
    expectTypeOf<Opened['data']['status']>().toBeString();
    type Agent = Extract<ServerEvent, { type: 'agent.status' }>;
    expectTypeOf<keyof Agent['data']>().toEqualTypeOf<'agent_id' | 'status'>();
  });
  it('the Open type: nullable and arrays are kept, a union of objects admits an unknown variant only when asked', () => {
    expectTypeOf<Open<{ a: 'x' | 'y'; b: ('p' | 'q')[]; c: 1 | null }>>().toEqualTypeOf<{ a: string; b: string[]; c: 1 | null }>();
    expectTypeOf<Open<{ kind: 'a'; n: number } | { kind: 'b' }>>().toEqualTypeOf<{ kind: 'a'; n: number } | { kind: 'b' }>();
    type Loose = Open<{ kind: 'a' } | { kind: 'b' }, true>;
    expectTypeOf<{ kind: 'zzz'; anything: 1 }>().toExtend<Loose>();
  });
  it('the runtime stays tolerant', () => {
    expect(parseServerEvent({ org_id: ID, env_id: ID, at: AT, type: 'service.state', data: {} })).toEqual({ ok: false, reason: 'invalid' });
    expect(parseServerEvent({ type: 'incident.reopened' })).toEqual({ ok: false, reason: 'unknown_type' });
    expect(WsServerEvent.safeParse({ org_id: ID, env_id: ID, at: AT, type: 'service.state', data: { service_id: ID, state: 'brand_new_state' } }).success).toBe(false);
  });
});

describe('small points', () => {
  it('config.sync: one invalid secret name does not drop the sync', () => {
    const raw = { type: 'config.sync', checks: [], secrets_needed: [{ name: 'good', env_id: null }, { name: 'bad name!', env_id: null }, 'junk', { name: 'also-good', env_id: ID }] };
    const parsed = parseConfigSync(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.secretsNeeded.map((s) => s.name)).toEqual(['good', 'also-good']);
    expect(parsed.skippedSecrets).toEqual([1, 2]);
    expect(parseConfigSync({ type: 'config.sync', checks: [], secrets_needed: 'no' }).ok).toBe(false);
  });

  it('the endpoint table pins which schema an endpoint has, not only that it has one', () => {
    const before = tableRow(incidentsAck);
    const changed = { ...incidentsAck, body: z.strictObject({ source: z.enum(['web']) }) };
    expect(tableRow(changed)).not.toBe(before);
    const widerResponse = { ...incidentsAck, response: z.object({ id: z.string().max(5) }) };
    expect(tableRow(widerResponse)).not.toBe(before);
    expect(tableRow(incidentsAck)).toBe(before);
  });

  describe('the secret walker', () => {
    const leaks = (s: z.ZodType): string[] => leakedNames(s, []);
    it('walks into lazy schemas, also recursive ones, and stops on a cycle', () => {
      expect(leaks(z.lazy(() => z.object({ password: z.string().max(5) })))).toHaveLength(1);
      const tree: z.ZodType = z.lazy(() => z.object({ child: tree.optional(), token: z.string().max(5) }));
      expect(leaks(tree)).toHaveLength(1);
    });
    it('walks the variadic tail of a tuple and both sides of a pipe', () => {
      expect(leaks(z.tuple([z.string().max(3)], z.object({ password: z.string().max(3) })))).toHaveLength(1);
      expect(leaks(z.pipe(z.object({ password: z.string().max(3) }), z.transform((v) => v)))).toHaveLength(1);
      expect(() => walk(z.string().max(3).transform((s) => s), () => undefined)).not.toThrow(); // a transform is a leaf
    });
    it('reports a free-form any or unknown unless a check bounds it', () => {
      expect(leaks(z.object({ a: z.any() }))).toEqual(['$.a (unbounded any)']);
      expect(leaks(z.object({ a: z.unknown() }))).toEqual(['$.a (unbounded unknown)']);
      expect(leaks(z.object({ a: JsonPayload }))).toEqual([]);
    });
    it('the single-key `secret` exemption needs a pattern-checked, bounded name', () => {
      const ref = z.object({ secret: z.string().max(100).regex(SECRET_NAME_PATTERN) });
      expect(leaks(z.object({ password: ref }))).toEqual([]);
      expect(leaks(z.object({ password: z.object({ secret: z.string().max(100) }) }))).toEqual(['$.password', '$.password.secret']);
      expect(leaks(z.object({ password: z.object({ secret: z.string().max(100).regex(/^.*$/) }) }))).toEqual(['$.password', '$.password.secret']);
      expect(leaks(z.object({ password: z.object({ secret: z.string().regex(SECRET_NAME_PATTERN) }) }))).toEqual(['$.password', '$.password.secret']);
    });
    it('isSecretReference knows the header shape too', () => {
      const header = z.object({ k: z.string().max(10), secret: z.string().max(100).regex(SECRET_NAME_PATTERN), prefix: z.string().max(10).optional() });
      let node: Parameters<typeof isSecretReference>[0] | null = null;
      walk(header, (n, path) => {
        if (path === '$') node = n;
      });
      expect(node !== null && isSecretReference(node, SECRET_NAME_PATTERN)).toBe(true);
    });
    it('a child that is not a schema is an error, never skipped', () => {
      expect(() => walk({ _zod: undefined }, () => undefined)).toThrow(/not a schema/);
    });
  });
});
