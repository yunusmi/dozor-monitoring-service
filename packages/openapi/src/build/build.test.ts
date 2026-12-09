import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { endpoints as contractList } from '../../../contracts/src/all-endpoints.ts';
import { ENDPOINT_TABLE } from '../../../contracts/src/endpoint-table.ts';
import { ErrorResponseTolerant } from '@dozor/contracts/common';
import { ALL_ENDPOINTS } from '../endpoints/index.ts';
import { type Json, type JsonObject, canonicalJson, isList, isObject, text } from '../json/index.ts';
import { buildOpenApiDocument } from './index.ts';

interface Row {
  readonly id: string;
  readonly method: string;
  readonly path: string;
  readonly auth: string;
  readonly flags: string;
  readonly scopes: readonly string[];
}

/** Reads the reviewed endpoint table of the contracts: `id METHOD path auth=S+B+T(a|b) ... flags=IRA ...`. */
function rows(): Row[] {
  return ENDPOINT_TABLE.map((line) => {
    const m = /^(\S+) (\S+) (\S+) auth=(\S+) .* flags=(\S{3}) /.exec(line);
    if (m === null) throw new Error(`unparsable table row: ${line}`);
    const [, id, method, path, auth, flags] = m;
    if (id === undefined || method === undefined || path === undefined || auth === undefined || flags === undefined) throw new Error('row');
    const scopes = [...auth.matchAll(/T\(([^)]*)\)/g)].flatMap((t) => (t[1] ?? '').split('|'));
    return { id, method, path, auth, flags, scopes };
  });
}

const PUBLIC = buildOpenApiDocument({ audience: 'public' });
const FULL = buildOpenApiDocument({ audience: 'all' });

function members(v: Json | undefined): JsonObject {
  if (!isObject(v)) throw new Error('expected an object');
  return { ...v };
}

interface Found {
  readonly id: string;
  readonly method: string;
  /** The full path as the contracts spell it (server prefix restored). */
  readonly path: string;
  readonly op: JsonObject;
}

function operationsOf(doc: JsonObject): Found[] {
  const out: Found[] = [];
  for (const [path, item] of Object.entries(members(doc['paths']))) {
    const i = members(item);
    const servers = i['servers'];
    const prefix = isList(servers) ? new URL(text(members(servers[0])['url'], 'server url')).pathname : '/api/v1';
    for (const [method, op] of Object.entries(i)) {
      if (method === 'servers') continue;
      const o = members(op);
      out.push({ id: text(o['operationId'], 'operationId'), method: method.toUpperCase(), path: `${prefix}${path}`, op: o });
    }
  }
  return out;
}

const strip = (s: unknown): Json => JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(s as object).filter(([k]) => k !== '$schema')))) as Json;

/** The contract's output schema without `additionalProperties: false` (responses are open: the API only adds). */
function open(v: Json): Json {
  if (isList(v)) return v.map(open);
  if (!isObject(v)) return v;
  return Object.fromEntries(Object.entries(v).filter(([k, c]) => !(k === 'additionalProperties' && c === false)).map(([k, c]) => [k, open(c)]));
}

function resolve(doc: JsonObject, v: Json): Json {
  const components = members(doc['components']);
  const walk = (x: Json): Json => {
    if (Array.isArray(x)) return x.map(walk);
    if (!isObject(x)) return x;
    const ref = x['$ref'];
    if (typeof ref === 'string') {
      const m = /^#\/components\/(\w+)\/(.+)$/.exec(ref);
      const target = m?.[1] === undefined || m[2] === undefined ? undefined : members(components[m[1]])[m[2]];
      if (target === undefined) throw new Error(`dangling ${ref}`);
      return walk(target);
    }
    return Object.fromEntries(Object.entries(x).map(([k, c]) => [k, walk(c)]));
  };
  return walk(v);
}

describe('the descriptors and the endpoint table agree (the document is built from the same list)', () => {
  it('the endpoint list of this package is the contracts list, in the same order', () => {
    expect(ALL_ENDPOINTS.map((e) => e.endpoint.id)).toEqual(contractList.map((e) => e.id));
    expect(ALL_ENDPOINTS.length).toBe(ENDPOINT_TABLE.length);
  });
});

describe('public document: every token-callable endpoint, nothing else', () => {
  const tokenRows = rows().filter((r) => r.scopes.length > 0);
  const found = operationsOf(PUBLIC);

  it('has the endpoints of the table with a T(scope) auth, exactly', () => {
    expect(tokenRows.length).toBeGreaterThan(20);
    expect(found.map((f) => `${f.id} ${f.method} ${f.path}`).sort()).toEqual(tokenRows.map((r) => `${r.id} ${r.method} ${r.path}`).sort());
  });

  it('every operation requires exactly its scopes (any one of them) and only the API token', () => {
    for (const r of tokenRows) {
      const f = found.find((x) => x.id === r.id);
      expect(f, r.id).toBeDefined();
      expect(f?.op['x-dozor-scopes'], r.id).toEqual(r.scopes);
      expect(f?.op['security'], r.id).toEqual(r.scopes.map((s) => ({ apiToken: [s] })));
      expect(f?.op['x-dozor-auth'], r.id).toEqual(['api_token']);
    }
  });

  it('lists only the API token as a security scheme', () => {
    expect(Object.keys(members(members(PUBLIC['components'])['securitySchemes']))).toEqual(['apiToken']);
  });

  it('does not describe any endpoint without a scope (sessions only, public, agent, path token)', () => {
    const ids = new Set(found.map((f) => f.id));
    for (const r of rows().filter((x) => x.scopes.length === 0)) expect(ids.has(r.id), r.id).toBe(false);
  });

  it('tags are the areas that are present', () => {
    const tags = (PUBLIC['tags'] as { name: string }[]).map((t) => t.name);
    expect(tags).toEqual(['services', 'checks', 'incidents', 'analytics', 'deploys']);
    for (const f of found) expect(tags).toContain((f.op['tags'] as string[])[0]);
  });

  it('describes the base URL and the error shape', () => {
    expect(PUBLIC['openapi']).toBe('3.1.0');
    expect(PUBLIC['servers']).toEqual([{ url: 'https://dozor.dev/api/v1' }]);
    const err = members(members(members(PUBLIC['components'])['schemas'])['ErrorResponse']);
    expect(resolve(PUBLIC, err)).toEqual(open(strip(z.toJSONSchema(ErrorResponseTolerant, { io: 'output', target: 'draft-2020-12' }))));
    const responses = members(members(PUBLIC['components'])['responses']);
    for (const r of Object.values(responses)) {
      expect(members(members(members(members(r)['content'])['application/json'])['schema'])['$ref']).toBe('#/components/schemas/ErrorResponse');
    }
  });
});

describe('full document', () => {
  const found = operationsOf(FULL);
  it('has every endpoint of the table, once', () => {
    expect(found.map((f) => `${f.id} ${f.method} ${f.path}`).sort()).toEqual(rows().map((r) => `${r.id} ${r.method} ${r.path}`).sort());
  });
  it('the public status endpoints keep their own server', () => {
    const status = members(members(FULL['paths'])['/{page}/status']);
    expect(status['servers']).toEqual([{ url: 'https://dozor.dev/public/v1' }]);
  });
  it('keeps the sessions and the other schemes', () => {
    expect(Object.keys(members(members(FULL['components'])['securitySchemes'])).sort()).toEqual(['agentBearer', 'apiToken', 'sessionCookie', 'userBearer']);
    const me = found.find((f) => f.id === 'me.get');
    expect(me?.op['security']).toEqual([{ sessionCookie: [] }, { userBearer: [] }]);
    const login = found.find((f) => f.id === 'auth.login');
    expect(login?.op['security']).toEqual([]);
    const ack = found.find((f) => f.id === 'incidents.ack');
    expect(ack?.op['x-dozor-auth']).toEqual(['session', 'bearer', 'api_token', 'action_token']);
  });
});

describe('Idempotency-Key, request bodies, responses', () => {
  for (const [name, doc] of [['public', PUBLIC], ['full', FULL]] as const) {
    it(`${name}: the header is on exactly the operations the flag I names`, () => {
      const byId = new Map(rows().map((r) => [r.id, r]));
      for (const f of operationsOf(doc)) {
        const has = isList(f.op['parameters']) && f.op['parameters'].some((p) => isObject(p) && p['$ref'] === '#/components/parameters/IdempotencyKey');
        expect(has, f.id).toBe(byId.get(f.id)?.flags.startsWith('I'));
        expect(f.op['x-dozor-idempotent'], f.id).toBe(has);
      }
      const p = members(members(members(doc['components'])['parameters'])['IdempotencyKey']);
      expect(p).toMatchObject({ name: 'Idempotency-Key', in: 'header', required: false });
    });
  }

  it('every schema equals the zod JSON Schema of its contract (nothing is written by hand)', () => {
    for (const { endpoint: e } of ALL_ENDPOINTS) {
      const f = operationsOf(FULL).find((x) => x.id === e.id);
      if (f === undefined) throw new Error(e.id);
      const body = z.toJSONSchema(e.body, { io: 'input', unrepresentable: 'any' });
      const rb = f.op['requestBody'];
      const isEmpty = body['type'] === 'object' && Object.keys(body['properties'] ?? {}).length === 0;
      if (isEmpty) expect(rb, e.id).toBeUndefined();
      else expect(resolve(FULL, members(members(members(rb)['content'])['application/json'])['schema'] ?? null), e.id).toEqual(strip(body));
      const primary = members(f.op['responses'])[String(e.status)];
      if (e.status === 204) {
        expect(members(primary)['content'], e.id).toBeUndefined();
      } else if (e.responses[0]?.binary === false && e.responses[0].contentType === 'application/json') {
        const want = open(strip(z.toJSONSchema(e.response, { io: 'output', unrepresentable: 'any' })));
        expect(resolve(FULL, members(members(members(primary)['content'])['application/json'])['schema'] ?? null), e.id).toEqual(want);
      }
    }
  });

  it('a body that is optional is not required; binary and csv responses keep their media type', () => {
    const f = operationsOf(FULL);
    const audit = members(members(f.find((x) => x.id === 'orgs.audit')?.op['responses'])['200']);
    expect(Object.keys(members(audit['content'])).sort()).toEqual(['application/json', 'text/csv']);
    const exp = members(members(f.find((x) => x.id === 'orgs.export')?.op['responses'])['200']);
    expect(members(members(members(exp['content'])['application/zip'])['schema'])).toEqual({ type: 'string', format: 'binary' });
    const copy = members(f.find((x) => x.id === 'environments.copy')?.op['responses']);
    expect(Object.keys(copy)).toEqual(expect.arrayContaining(['200', '201']));
    const nobody = f.find((x) => x.id === 'incidents.resolve');
    expect(nobody?.op['requestBody']).toBeUndefined();
  });

  it('an endpoint with a path parameter documents it as required and 404s; a list does not', () => {
    const f = operationsOf(PUBLIC);
    const get = f.find((x) => x.id === 'services.get');
    expect(get?.op['parameters']).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'id', in: 'path', required: true })]));
    expect(members(get?.op['responses'])['404']).toBeDefined();
    expect(members(f.find((x) => x.id === 'services.list')?.op['responses'])['404']).toBeUndefined();
    const query = (f.find((x) => x.id === 'services.list')?.op['parameters'] as JsonObject[]).filter((p) => p['in'] === 'query').map((p) => p['name']);
    expect(query).toEqual(expect.arrayContaining(['env', 'type']));
  });

  it('every reference resolves, operation ids are unique, path placeholders match the path parameters', () => {
    for (const doc of [PUBLIC, FULL]) {
      resolve(doc, doc['paths'] ?? null);
      const ids = operationsOf(doc).map((o) => o.id);
      expect(new Set(ids).size).toBe(ids.length);
      for (const [path, item] of Object.entries(members(doc['paths']))) {
        const holders = [...path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
        for (const [method, op] of Object.entries(members(item))) {
          if (method === 'servers') continue;
          const named = ((members(op)['parameters'] ?? []) as JsonObject[]).filter((p) => p['in'] === 'path').map((p) => p['name']).sort();
          expect(named, `${method} ${path}`).toEqual(holders);
        }
      }
    }
  });

  it('this contract set needs no input-type fallback (a change that needs one shows here and in the fingerprints)', () => {
    for (const f of operationsOf(FULL)) expect(f.op['x-dozor-input-type-fallback'], f.id).toBeUndefined();
  });
});

describe('determinism', () => {
  it('the same options give the same document and the same bytes', () => {
    expect(buildOpenApiDocument({ audience: 'public' })).toEqual(PUBLIC);
    expect(canonicalJson(buildOpenApiDocument({ audience: 'public' }))).toBe(canonicalJson(PUBLIC));
    expect(canonicalJson(buildOpenApiDocument({ audience: 'all' }))).toBe(canonicalJson(FULL));
  });
  it('paths are sorted and the text has sorted keys at every depth', () => {
    const keys = Object.keys(members(PUBLIC['paths']));
    expect(keys).toEqual([...keys].sort());
    const walk = (v: Json): void => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (isObject(v)) {
        const ks = Object.keys(v);
        expect(ks).toEqual([...ks].sort());
        Object.values(v).forEach(walk);
      }
    };
    walk(JSON.parse(canonicalJson(PUBLIC)) as Json);
  });
  it('options change what they say: origin and version; a path in the origin is refused', () => {
    const d = buildOpenApiDocument({ audience: 'public', origin: 'https://eu.dozor.dev', version: '9.9.9' });
    expect(d['servers']).toEqual([{ url: 'https://eu.dozor.dev/api/v1' }]);
    expect(members(d['info'])['version']).toBe('9.9.9');
    expect(() => buildOpenApiDocument({ audience: 'public', origin: 'https://dozor.dev/x' })).toThrow();
    expect(() => buildOpenApiDocument({ audience: 'public', origin: 'dozor.dev' })).toThrow();
  });
});

describe('Terraform marks', () => {
  const tf = members(PUBLIC['x-dozor-terraform']);
  const resources = tf['resources'] as JsonObject[];
  const full = members(FULL['x-dozor-terraform'])['resources'] as JsonObject[];

  it('every mapped operation exists in the contracts, and carries its mark when it is in the document', () => {
    const found = operationsOf(FULL);
    for (const r of full) {
      for (const o of r['operations'] as JsonObject[]) {
        const f = found.find((x) => x.id === o['operation_id']);
        expect(f, text(o['operation_id'], 'operation_id')).toBeDefined();
        expect(f?.op['x-dozor-terraform']).toEqual({ resource: r['name'], role: o['role'] });
      }
    }
  });

  it('services have the managed_by marker (terraform | null); no other resource does', () => {
    const marked = full.filter((r) => r['managed_by_field'] === true).map((r) => r['name']);
    expect(marked).toEqual(['dozor_service']);
    const mb = members(members(tf['managed_by'])['schema']);
    expect(mb['anyOf']).toEqual([{ type: 'string', enum: ['terraform'] }, { type: 'null' }]);
    const create = operationsOf(PUBLIC).find((x) => x.id === 'services.create');
    const props = members(members(members(members(create?.op['requestBody'])['content'])['application/json'])['schema'])['properties'];
    expect(Object.keys(members(props))).toContain('managed_by');
  });

  it('the public summary lists only what the document describes, and names the rest without notes', () => {
    expect(resources.map((r) => r['name'])).toEqual(['dozor_service', 'dozor_check']);
    const inDoc = new Set(operationsOf(PUBLIC).map((o) => o.id));
    for (const r of resources) {
      expect(Object.keys(r).sort()).toEqual(['managed_by_field', 'name', 'operations']);
      for (const o of r['operations'] as JsonObject[]) expect(inDoc.has(text(o['operation_id'], 'operation_id'))).toBe(true);
    }
    expect(tf['not_token_callable_yet']).toEqual(['dozor_environment', 'dozor_alert_route', 'dozor_channel', 'dozor_status_page', 'dozor_maintenance']);
    expect(JSON.stringify(tf)).not.toMatch(/environments\.|routes\.|channels\.|statusPages\.|maintenance\./);
    expect(JSON.stringify(tf)).not.toContain('contracts have no');
  });

  it('the full summary has every resource with its operations and flags', () => {
    for (const r of full) for (const o of r['operations'] as JsonObject[]) expect(o['in_document'], text(o['operation_id'], 'operation_id')).toBe(true);
    const tokenFlags = full.flatMap((r) => (r['operations'] as JsonObject[]).filter((o) => o['token_callable'] === true).map((o) => text(o['operation_id'], 'operation_id')));
    expect(tokenFlags.sort()).toEqual(['checks.create', 'checks.delete', 'checks.list', 'checks.update', 'services.create', 'services.delete', 'services.get', 'services.list', 'services.setDeps', 'services.setEnv', 'services.update']);
    expect(full.find((r) => r['name'] === 'dozor_check')?.['missing_roles']).toEqual(['read']);
    expect(full.find((r) => r['name'] === 'dozor_environment')?.['missing_roles']).toEqual(['read', 'update', 'delete']);
  });
});

describe('additive API: responses are open', () => {
  const found = operationsOf(PUBLIC);

  it('no response schema is closed; request bodies keep their strictness', () => {
    for (const f of found) {
      const text = JSON.stringify(members(f.op['responses']));
      expect(text, f.id).not.toContain('"additionalProperties":false');
    }
    const create = found.find((x) => x.id === 'services.create');
    expect(JSON.stringify(create?.op['requestBody'])).toContain('"additionalProperties":false');
  });

  it('the error body accepts an unknown code and extra members (checked with z.fromJSONSchema)', () => {
    const errorSchema = resolve(PUBLIC, { $ref: '#/components/schemas/ErrorResponse' });
    const err = z.fromJSONSchema(errorSchema as Parameters<typeof z.fromJSONSchema>[0]);
    expect(err.safeParse({ error: { code: 'rate_limited', message: 'slow down' } }).success).toBe(true);
    expect(err.safeParse({ error: { code: 'a_code_from_a_newer_server', message: 'm', field: 'body.x', extra: 1 }, request_id: 'r' }).success).toBe(true);
    expect(err.safeParse({ error: { message: 'no code' } }).success).toBe(false);
  });

  it('an object response accepts an extra property (a real response schema from the document)', () => {
    const op = found.find((x) => x.id === 'incidents.note');
    const ok = members(members(op?.op['responses'])['201']);
    const schema = members(resolve(PUBLIC, members(members(ok['content'])['application/json'])['schema'] ?? null));
    const sample = sampleOf(schema);
    const parser = z.fromJSONSchema(schema);
    expect(parser.safeParse(sample).success).toBe(true);
    expect(parser.safeParse({ ...(sample as object), added_by_a_newer_server: true }).success).toBe(true);
    expect(parser.safeParse({}).success).toBe(false);
  });
});

/** A minimal value for a simple object schema: enough for the required properties of a flat response. */
function sampleOf(s: JsonObject): Json {
  const props = isObject(s['properties']) ? s['properties'] : {};
  const out: JsonObject = {};
  for (const name of isList(s['required']) ? s['required'].map((r) => text(r, 'required')) : []) {
    const p = members(props[name]);
    out[name] = valueOf(p);
  }
  return out;
}

function valueOf(p: JsonObject): Json {
  if (isList(p['enum'])) return p['enum'][0] ?? null;
  if (isList(p['anyOf'])) return valueOf(members(p['anyOf'][0]));
  switch (p['type']) {
    case 'string':
      return p['format'] === 'uuid' ? '018f3b5e-7c1a-7b2c-8d3e-4f5a6b7c8d9e' : p['format'] === 'date-time' ? '2026-12-01T10:00:00+03:00' : 'x';
    case 'integer':
    case 'number':
      return typeof p['minimum'] === 'number' ? p['minimum'] : 1;
    case 'boolean':
      return true;
    case 'array':
      return [];
    case 'null':
      return null;
    case 'object':
      return sampleOf(p);
    default:
      // `{}` is any value.
      if (Object.keys(p).length === 0) return 'x';
      throw new Error(`no sample for ${JSON.stringify(p)}`);
  }
}

describe('errors, cookie, query hints, roles', () => {
  const found = operationsOf(PUBLIC);
  it('every operation can answer 409, 429 and default; body operations 413', () => {
    for (const f of found) {
      const r = members(f.op['responses']);
      expect(r['409'], f.id).toBeDefined();
      expect(r['429'], f.id).toBeDefined();
      expect(r['default'], f.id).toBeDefined();
      expect(r['413'] !== undefined, f.id).toBe(f.op['requestBody'] !== undefined);
    }
    expect(members(found.find((x) => x.id === 'analytics.get')?.op['responses'])['409']).toBeDefined();
  });

  it('the session cookie has the real name and mentions the development variant', () => {
    const c = members(members(members(FULL['components'])['securitySchemes'])['sessionCookie']);
    expect(c['name']).toBe('__Host-dozor_session');
    expect(c['description']).toContain('dozor_session');
  });

  it('a numeric query parameter keeps its bounds and a string default', () => {
    const list = found.find((x) => x.id === 'services.list');
    const limit = (list?.op['parameters'] as JsonObject[]).find((p) => p['name'] === 'limit');
    const s = members(limit?.['schema']);
    expect(s['type']).toBe('string');
    expect(s['default']).toBe('50');
    expect(s['x-dozor-minimum']).toBe(1);
    expect(s['x-dozor-maximum']).toBe(200);
    const incidents = (found.find((x) => x.id === 'incidents.list')?.op['parameters'] as JsonObject[]).find((p) => p['name'] === 'limit');
    expect(members(incidents?.['schema'])['x-dozor-maximum']).toBeTypeOf('number');
  });

  it('the public document has no roles; the full one has them', () => {
    for (const f of found) {
      expect(f.op['x-dozor-min-role'], f.id).toBeUndefined();
      expect(f.op['x-dozor-action'], f.id).toBeUndefined();
      expect(f.op['x-dozor-field-roles'], f.id).toBeUndefined();
    }
    const me = operationsOf(FULL).find((x) => x.id === 'me.get');
    expect(me?.op['x-dozor-min-role']).toBe('user');
  });
});
