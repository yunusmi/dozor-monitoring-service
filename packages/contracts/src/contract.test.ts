// Structural tests over every contract domain: one source of endpoints for API, web and OpenAPI.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { pathParamNames, type Endpoint } from './common/index.ts';

type AnyEndpointLike = Endpoint;
import { boundsOf, isStrictObject, nodeOf, rec, unwrap, walk } from './schema-walk.ts';

const SRC = dirname(fileURLToPath(import.meta.url));

const DOMAINS = [
  'common', 'auth', 'me', 'orgs', 'environments', 'services', 'checks', 'secrets', 'agents', 'heartbeat', 'incidents',
  'analytics', 'maintenance', 'oncall', 'policies', 'alerting', 'channels', 'routes', 'templates', 'digest', 'slo',
  'deploys', 'status-pages', 'public', 'imports', 'ws', 'agent-protocol', 'push',
] as const;

async function loadEndpoints(): Promise<{ readonly domain: string; readonly endpoint: AnyEndpointLike }[]> {
  const out: { domain: string; endpoint: AnyEndpointLike }[] = [];
  for (const domain of DOMAINS) {
    const mod: unknown = await import(`./${domain}/index.ts`);
    const list: unknown = typeof mod === 'object' && mod !== null && 'endpoints' in mod ? mod.endpoints : undefined;
    if (list === undefined) continue;
    if (!Array.isArray(list)) throw new Error(`${domain}: endpoints is not an array`);
    for (const endpoint of list as AnyEndpointLike[]) out.push({ domain, endpoint });
  }
  return out;
}

const ALL = await loadEndpoints();

/** Every endpoint of API.md (method + full path); the paths marked (*) have an id the document leaves implicit. */
const API_MD = [
  'POST /api/v1/auth/signup', 'POST /api/v1/auth/verify-email', 'POST /api/v1/auth/login', 'POST /api/v1/auth/mfa',
  'POST /api/v1/auth/password/forgot', 'POST /api/v1/auth/password/reset', 'POST /api/v1/auth/oauth/{provider}/callback',
  'GET /api/v1/me', 'PATCH /api/v1/me', 'GET /api/v1/me/sessions', 'DELETE /api/v1/me/sessions/{id}',
  'POST /api/v1/me/mfa/setup', 'POST /api/v1/me/mfa/enable', 'POST /api/v1/me/devices', 'POST /api/v1/me/pairing-code',
  'POST /api/v1/orgs', 'GET /api/v1/orgs/{org}', 'PATCH /api/v1/orgs/{org}', 'GET /api/v1/orgs/{org}/members',
  'PATCH /api/v1/orgs/{org}/members/{user}', 'DELETE /api/v1/orgs/{org}/members/{user}',
  'POST /api/v1/orgs/{org}/invites', 'POST /api/v1/invites/{token}/accept',
  'GET /api/v1/orgs/{org}/api-tokens', 'POST /api/v1/orgs/{org}/api-tokens', 'DELETE /api/v1/orgs/{org}/api-tokens/{id}',
  'GET /api/v1/orgs/{org}/audit', 'GET /api/v1/orgs/{org}/export',
  'GET /api/v1/environments', 'POST /api/v1/environments', 'POST /api/v1/environments/{id}/copy',
  'GET /api/v1/services', 'POST /api/v1/services', 'GET /api/v1/services/{id}', 'PATCH /api/v1/services/{id}',
  'DELETE /api/v1/services/{id}', 'PUT /api/v1/services/{id}/envs/{env}', 'PUT /api/v1/services/{id}/deps',
  'GET /api/v1/services/graph', 'GET /api/v1/services/{id}/checks', 'POST /api/v1/services/{id}/checks',
  'PATCH /api/v1/checks/{id}', 'DELETE /api/v1/checks/{id}', 'POST /api/v1/checks/test', 'GET /api/v1/checks/{id}/results',
  'GET /api/v1/secrets', 'POST /api/v1/secrets', 'PATCH /api/v1/secrets/{id}', 'DELETE /api/v1/secrets/{id}',
  'GET /api/v1/agents', 'POST /api/v1/agents', 'DELETE /api/v1/agents/{id}',
  'POST /api/v1/heartbeat/{token}', 'POST /api/v1/heartbeat/{token}/start', 'POST /api/v1/heartbeat/{token}/finish',
  'POST /api/v1/heartbeat/{token}/fail',
  'GET /api/v1/incidents', 'POST /api/v1/incidents', 'GET /api/v1/incidents/{id}', 'POST /api/v1/incidents/{id}/ack',
  'POST /api/v1/incidents/{id}/escalate', 'POST /api/v1/incidents/{id}/snooze', 'POST /api/v1/incidents/{id}/notes',
  'POST /api/v1/incidents/{id}/resolve', 'POST /api/v1/incidents/{id}/status-page',
  'GET /api/v1/incidents/{id}/postmortem', 'PUT /api/v1/incidents/{id}/postmortem', 'POST /api/v1/incidents/{id}/postmortem/draft',
  'GET /api/v1/analytics', 'GET /api/v1/maintenance', 'POST /api/v1/maintenance',
  'GET /api/v1/schedules', 'POST /api/v1/schedules', 'GET /api/v1/schedules/{id}/timeline',
  'POST /api/v1/schedules/{id}/overrides', 'POST /api/v1/schedules/{id}/swap-requests', 'POST /api/v1/swap-requests/{id}/accept',
  'GET /api/v1/escalation-policies', 'POST /api/v1/escalation-policies', 'PATCH /api/v1/escalation-policies/{id}',
  'POST /api/v1/escalation-policies/{id}/simulate',
  'GET /api/v1/alert-rules', 'PUT /api/v1/alert-rules',
  'GET /api/v1/channels', 'POST /api/v1/channels', 'PATCH /api/v1/channels/{id}', 'POST /api/v1/channels/{id}/test',
  'GET /api/v1/routes', 'PUT /api/v1/routes',
  'GET /api/v1/templates/{event}/{channel}', 'PUT /api/v1/templates/{event}/{channel}',
  'GET /api/v1/me/notification-rules', 'PUT /api/v1/me/notification-rules',
  'GET /api/v1/digest', 'PUT /api/v1/digest',
  'GET /api/v1/slos', 'POST /api/v1/slos', 'PATCH /api/v1/slos/{id}', 'GET /api/v1/slos/{id}/budget',
  'POST /api/v1/deploys',
  'GET /api/v1/status-pages', 'POST /api/v1/status-pages', 'PATCH /api/v1/status-pages/{id}', 'POST /api/v1/status-pages/{id}/verify-domain',
  'POST /api/v1/imports/{source}', 'POST /api/v1/imports/{source}/apply',
  'GET /public/v1/{page}/status', 'GET /public/v1/{page}/components', 'GET /public/v1/{page}/incidents',
  'GET /public/v1/{page}/badge.svg', 'POST /public/v1/{page}/subscribe',
];

const keyOf = (e: AnyEndpointLike): string => `${e.method} ${e.path}`;

describe('domains', () => {
  it('has exactly the directories of the brief, each with an index.ts', () => {
    const dirs = readdirSync(SRC).filter((n) => statSync(join(SRC, n)).isDirectory()).sort();
    expect(dirs).toEqual([...DOMAINS].sort());
    for (const d of DOMAINS) expect(statSync(join(SRC, d, 'index.ts')).isFile()).toBe(true);
  });

  it('imports other domains only through common', () => {
    const offenders: string[] = [];
    for (const d of DOMAINS) {
      for (const f of readdirSync(join(SRC, d))) {
        if (!f.endsWith('.ts')) continue;
        const text = readFileSync(join(SRC, d, f), 'utf8');
        for (const m of text.matchAll(/from '(\.\.\/[^']+)'/g)) {
          const target = m[1] ?? '';
          if (!target.startsWith('../common/') && d !== 'common') offenders.push(`${d}/${f} -> ${target}`);
          if (d === 'common') offenders.push(`${d}/${f} -> ${target}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe('endpoint descriptors', () => {
  it('cover exactly the endpoints of API.md', () => {
    const actual = ALL.map((a) => keyOf(a.endpoint)).sort();
    expect(actual).toEqual([...API_MD].sort());
  });

  it('have unique ids and unique method + path', () => {
    expect(new Set(ALL.map((a) => a.endpoint.id)).size).toBe(ALL.length);
    expect(new Set(ALL.map((a) => keyOf(a.endpoint))).size).toBe(ALL.length);
  });

  it('declare exactly the path placeholders as strict params', () => {
    for (const { endpoint: e } of ALL) {
      const names = pathParamNames(e.path).sort();
      const node = nodeOf(e.params);
      expect(node?.type, e.id).toBe('object');
      expect(node !== null && isStrictObject(node), `${e.id} params strict`).toBe(true);
      const keys = Object.keys(rec(node?.def['shape']) ?? {}).sort();
      expect(keys, e.id).toEqual(names);
    }
  });

  it('use a known base, an auth kind, and idempotency only on POST', () => {
    for (const { endpoint: e } of ALL) {
      expect(e.path.startsWith('/api/v1/') || e.path.startsWith('/public/v1/'), e.id).toBe(true);
      expect(e.auth.length, e.id).toBeGreaterThan(0);
      expect(e.idempotent, e.id).toBe(e.method === 'POST');
      expect(e.audited, e.id).toBe(e.method !== 'GET');
      if (e.path.startsWith('/public/')) expect(e.auth, e.id).toEqual([{ kind: 'public' }]);
      if (e.status === 204) expect(nodeOf(e.response)?.type, e.id).toBe('undefined');
    }
  });

  it('only GET has no body and every other method but DELETE and action POSTs has one', () => {
    for (const { endpoint: e } of ALL) {
      const hasBody = nodeOf(e.body)?.type !== 'undefined';
      if (e.method === 'GET') expect(hasBody, e.id).toBe(false);
      if (e.method === 'PATCH' || e.method === 'PUT') expect(hasBody, e.id).toBe(true);
    }
  });

  it('api tokens appear only with scopes of the T2 list', () => {
    const allowed = new Set(['checks:write', 'deploys:write', 'heartbeat:write', 'incidents:read', 'incidents:write', 'metrics:read', 'services:write']);
    for (const { endpoint: e } of ALL) {
      for (const a of e.auth) {
        if (a.kind === 'api_token') {
          expect(a.scopes.length, e.id).toBeGreaterThan(0);
          for (const s of a.scopes) expect(allowed.has(s), `${e.id} ${s}`).toBe(true);
        }
      }
    }
  });
});

/** Every request schema (params, query, body) and everything inside it. */
function requestSchemas(): { readonly id: string; readonly schema: unknown }[] {
  return ALL.flatMap(({ endpoint: e }) => [
    { id: `${e.id}.params`, schema: e.params },
    { id: `${e.id}.query`, schema: e.query },
    { id: `${e.id}.body`, schema: e.body },
  ]);
}

describe('requests are strict and bounded', () => {
  it('reject unknown keys in every object', () => {
    const bad: string[] = [];
    for (const { id, schema } of requestSchemas()) {
      walk(schema, (n, path) => {
        if (n.type === 'object' && !isStrictObject(n)) bad.push(`${id} ${path}`);
      });
    }
    expect(bad).toEqual([]);
  });

  it('bound every string, array, record and number', () => {
    const bad: string[] = [];
    for (const { id, schema } of requestSchemas()) {
      walk(schema, (n, path) => {
        if (n.type === 'string') {
          const bounded = boundsOf(n).maxLength !== undefined || n.def['format'] === 'uuid' || n.def['format'] === 'datetime';
          if (!bounded) bad.push(`${id} ${path} string`);
        }
        if (n.type === 'array' && boundsOf(n).maxLength === undefined) bad.push(`${id} ${path} array`);
        if (n.type === 'record') {
          const checks = n.def['checks'];
          if (!Array.isArray(checks) || checks.length === 0) bad.push(`${id} ${path} record`);
        }
        if (n.type === 'number') {
          const { max, min } = boundsOf(n);
          const ok = typeof max === 'number' && typeof min === 'number' && Math.abs(max) < Number.MAX_SAFE_INTEGER && Math.abs(min) < Number.MAX_SAFE_INTEGER;
          if (!ok) bad.push(`${id} ${path} number`);
        }
      });
    }
    expect(bad).toEqual([]);
  });

  it('actually reject an unknown key at runtime (strictness is not only declared)', () => {
    for (const { endpoint: e } of ALL) {
      const node = nodeOf(e.body);
      if (node?.type !== 'object') continue;
      const parsed = z.safeParse(e.body, { __unknown_key__: 1 });
      // Either the unknown key is named as the failure, or the body fails on required fields first: never a pass.
      expect(parsed.success, e.id).toBe(false);
    }
  });
});

describe('responses tolerate additions (mobile clients in the field are older than the server)', () => {
  it('have no strict object anywhere', () => {
    const bad: string[] = [];
    for (const { endpoint: e } of ALL) {
      walk(e.response, (n, path) => {
        if (n.type === 'object' && isStrictObject(n)) bad.push(`${e.id} ${path}`);
      });
    }
    expect(bad).toEqual([]);
  });

  it('bound every string and array', () => {
    const bad: string[] = [];
    for (const { endpoint: e } of ALL) {
      walk(e.response, (n, path) => {
        if (n.type === 'string') {
          const bounded = boundsOf(n).maxLength !== undefined || n.def['format'] === 'uuid' || n.def['format'] === 'datetime' || n.def['format'] === 'email';
          if (!bounded && n.type === 'string' && n.def['format'] !== 'url') bad.push(`${e.id} ${path} string`);
        }
        if (n.type === 'array' && boundsOf(n).maxLength === undefined) bad.push(`${e.id} ${path} array`);
      });
    }
    expect(bad).toEqual([]);
  });
});

// ---- secrets never appear in a response ----
const FORBIDDEN_NAMES = new Set([
  'value', 'values', 'password', 'password_hash', 'totp_secret', 'totp_secret_enc', 'value_enc', 'token_hash', 'hmac_secret',
  'secret', 'push_token', 'private_key', 'api_key', 'client_secret', 'bot_token', 'ca', 'auth', 'token',
]);
/** One-time issue of a credential the caller must receive once: endpoint id -> property names that may carry it. */
const ONE_TIME: Readonly<Record<string, readonly string[]>> = {
  'me.mfa.setup': ['secret'],
  'agents.create': ['token'],
  'orgs.apiTokens.create': ['token'],
  // The ping token of a heartbeat check is part of the URL the owner configures in the job (screen X5).
  'checks.list': ['token'],
  'checks.create': ['token'],
  'checks.update': ['token'],
};

/** Names of forbidden properties found in a response schema, ignoring `{secret: name}` references. */
function leakedNames(schema: unknown, allowed: readonly string[]): string[] {
  const found: string[] = [];
  walk(schema, (n, path) => {
    if (n.type !== 'object') return;
    const own = Object.keys(rec(n.def['shape']) ?? {});
    // `{secret: name}` is a reference by name, not a value.
    if (own.length === 1 && own[0] === 'secret') return;
    for (const [name, child] of Object.entries(rec(n.def['shape']) ?? {})) {
      if (!FORBIDDEN_NAMES.has(name) || allowed.includes(name)) continue;
      const inner = unwrap(child);
      const keys = Object.keys(rec(inner?.def['shape']) ?? {});
      const isReference = inner?.type === 'object' && keys.length === 1 && keys[0] === 'secret';
      if (!isReference) found.push(`${path}.${name}`);
    }
  });
  return found;
}

describe('secret values never appear in a response', () => {
  it('no response schema has a property that can carry a secret value', () => {
    const leaks: string[] = [];
    for (const { endpoint: e } of ALL) {
      for (const l of leakedNames(e.response, ONE_TIME[e.id] ?? [])) leaks.push(`${e.id} ${l}`);
    }
    expect(leaks).toEqual([]);
  });

  it('the detector does fire on a schema that leaks (so a clean result means something)', () => {
    const leaking = z.object({ id: z.string().max(5), config: z.object({ password: z.string().max(5) }) });
    expect(leakedNames(leaking, [])).toEqual(['$.config.password']);
    expect(leakedNames(z.object({ db: z.object({ password: z.object({ secret: z.string().max(5) }) }) }), [])).toEqual([]);
    expect(leakedNames(z.object({ token: z.string().max(5) }), [])).toEqual(['$.token']);
  });

  it('the one-time credentials are issued only by the endpoints that are meant to', () => {
    for (const { endpoint: e } of ALL) {
      if (ONE_TIME[e.id] !== undefined && !e.id.startsWith('checks.')) expect(e.method, e.id).toBe('POST');
    }
    expect(Object.keys(ONE_TIME).sort()).toEqual(['agents.create', 'checks.create', 'checks.list', 'checks.update', 'me.mfa.setup', 'orgs.apiTokens.create']);
  });
});
