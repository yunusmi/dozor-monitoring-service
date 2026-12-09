// WebSocket, agent protocol, push payloads, and compatibility of responses with older mobile clients.
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AgentToServer, ServerToAgent } from './agent-protocol/index.ts';
import { LoginResponse } from './auth/index.ts';
import { SessionResponse } from './common/index.ts';
import { Incident } from './incidents/index.ts';
import { Me } from './me/index.ts';
import { PublicStatus } from './public/index.ts';
import { ApnsPayload, PushData } from './push/index.ts';
import { CreateServiceRequest, Service } from './services/index.ts';
import { WS_EVENT_TYPES, WsClientMessage, WsServerEvent, parseServerEvent } from './ws/index.ts';

const ID = '018f3b5e-7c1a-7b2c-8d3e-4f5a6b7c8d9e';
const AT = '2026-12-01T10:00:00+03:00';
const env = { org_id: ID, env_id: ID, at: AT };
const incidentData = { incident_id: ID, number: 147, status: 'triggered', severity: 'critical' };

const events: Record<string, unknown> = {
  'check.result': { check_id: ID, location: 'fra', ok: false, latency_ms: null, status: 503 },
  'service.state': { service_id: ID, state: 'critical' },
  'incident.opened': incidentData,
  'incident.updated': incidentData,
  'incident.acked': incidentData,
  'incident.escalated': incidentData,
  'incident.resolved': incidentData,
  'incident.event': { incident_id: ID, event_id: ID, event_type: 'note' },
  'agent.status': { agent_id: ID, status: 'offline' },
  'schedule.changed': { schedule_id: ID },
};

describe('websocket', () => {
  it('has a schema for every event of API.md', () => {
    expect(Object.keys(events).sort()).toEqual([...WS_EVENT_TYPES].sort());
    for (const [type, data] of Object.entries(events)) {
      expect(WsServerEvent.safeParse({ ...env, type, data }).success, type).toBe(true);
    }
  });
  it('the payload must match the type', () => {
    expect(WsServerEvent.safeParse({ ...env, type: 'service.state', data: events['agent.status'] }).success).toBe(false);
    expect(WsServerEvent.safeParse({ ...env, type: 'incident.opened', data: { ...incidentData, number: 0 } }).success).toBe(false);
    expect(WsServerEvent.safeParse({ ...env, at: '2026-12-01T10:00:00', type: 'schedule.changed', data: events['schedule.changed'] }).success).toBe(false);
  });
  it('an older client keeps working when the server adds fields or event types', () => {
    const extra = { ...env, type: 'service.state', data: { ...(events['service.state'] as object), new_field: 1 }, new_envelope_field: true };
    expect(parseServerEvent(extra).ok).toBe(true);
    expect(parseServerEvent({ ...env, type: 'incident.reopened', data: {} })).toEqual({ ok: false, reason: 'unknown_type' });
    expect(parseServerEvent({ ...env, type: 'service.state', data: {} })).toEqual({ ok: false, reason: 'invalid' });
    expect(parseServerEvent(null)).toEqual({ ok: false, reason: 'invalid' });
    expect(parseServerEvent('x')).toEqual({ ok: false, reason: 'invalid' });
    expect(parseServerEvent({ type: 5 })).toEqual({ ok: false, reason: 'invalid' });
  });
  it('client messages are strict and bounded', () => {
    expect(WsClientMessage.safeParse({ type: 'subscribe', org_id: ID, env_ids: [ID] }).success).toBe(true);
    expect(WsClientMessage.safeParse({ type: 'subscribe', org_id: ID, env_ids: [ID], x: 1 }).success).toBe(false);
    expect(WsClientMessage.safeParse({ type: 'subscribe', org_id: ID, env_ids: Array.from({ length: 101 }, () => ID) }).success).toBe(false);
    expect(WsClientMessage.safeParse({ type: 'unsubscribe', org_id: ID }).success).toBe(true);
  });
});

describe('agent protocol', () => {
  it('agent -> server messages (hello, result, discover.result, heartbeat)', () => {
    expect(AgentToServer.safeParse({ type: 'hello', version: '1.2.0', hostname: 'h', networks: ['10.0.0.0/24'] }).success).toBe(true);
    expect(AgentToServer.safeParse({ type: 'result', check_id: ID, env_id: ID, ok: true, latency_ms: 12, error: null, payload: { a: 1 } }).success).toBe(true);
    expect(AgentToServer.safeParse({ type: 'discover.result', items: [{ kind: 'kafka', host: 'k1', port: 9092 }] }).success).toBe(true);
    expect(AgentToServer.safeParse({ type: 'heartbeat' }).success).toBe(true);
  });
  it('rejects malformed agent messages: unknown keys, NaN latency, bad port, unknown type', () => {
    expect(AgentToServer.safeParse({ type: 'heartbeat', x: 1 }).success).toBe(false);
    expect(AgentToServer.safeParse({ type: 'result', check_id: ID, env_id: ID, ok: true, latency_ms: Number.NaN, error: null, payload: null }).success).toBe(false);
    expect(AgentToServer.safeParse({ type: 'result', check_id: ID, env_id: ID, ok: true, latency_ms: -1, error: null, payload: null }).success).toBe(false);
    expect(AgentToServer.safeParse({ type: 'discover.result', items: [{ kind: 'kafka', host: 'k1', port: 70000 }] }).success).toBe(false);
    expect(AgentToServer.safeParse({ type: 'discover.result', items: [{ kind: 'mysql', host: 'k1', port: 3306 }] }).success).toBe(false);
    expect(AgentToServer.safeParse({ type: 'nope' }).success).toBe(false);
    expect(AgentToServer.safeParse({ type: 'discover.result', items: Array.from({ length: 1001 }, () => ({ kind: 'redis', host: 'h', port: 1 })) }).success).toBe(false);
  });
  it('server -> agent messages (config.sync, check.run_now, update.available)', () => {
    const sync = {
      type: 'config.sync',
      checks: [{ id: ID, env_ids: [ID], targets: [{ env_id: ID, base_url: 'https://api.example.com' }], interval_s: 30, timeout_ms: 5000, kind: 'tcp', config: { host: 'db', port: 5432 } }],
      secrets_needed: [{ name: 'pg-password', env_id: null }],
    };
    expect(ServerToAgent.safeParse(sync).success).toBe(true);
    expect(ServerToAgent.safeParse({ ...sync, added_later: 1 }).success).toBe(true);
    expect(ServerToAgent.safeParse({ type: 'check.run_now', check_id: ID }).success).toBe(true);
    const upd = { type: 'update.available', version: '1.3.0', url: 'https://dozor.dev/agent/1.3.0', sha256: 'a'.repeat(64) };
    expect(ServerToAgent.safeParse(upd).success).toBe(true);
    expect(ServerToAgent.safeParse({ ...upd, sha256: 'A'.repeat(64) }).success).toBe(false);
    expect(ServerToAgent.safeParse({ ...upd, sha256: 'a'.repeat(63) }).success).toBe(false);
    expect(ServerToAgent.safeParse({ ...upd, url: 'http://evil.example/agent' }).success).toBe(false);
  });
  it('config.sync has no place for a secret value: an extra value is dropped on parse', () => {
    const parsed = ServerToAgent.parse({ type: 'config.sync', checks: [], secrets_needed: [{ name: 'pw', env_id: null, value: 'leak' }] });
    expect(JSON.stringify(parsed)).not.toContain('leak');
  });
});

// The agent's bounded-json parser (apps/agent/src/protocol/bounded-json.ts, mirrored by apps/api/src/modules/agents/bounded-json.ts)
// refuses a whole server message when a key is not an identifier, is longer than 64 characters, or an object has over 64 keys.
// This test WALKS the zod schemas of ServerToAgent (zod 4 `_zod.def`): every declared object key is checked, through unions,
// optional/nullable/default wrappers, pipes, arrays, tuples and record values. Keys of `record` (user data such as headers)
// are not declared by the schema, so only the record's value schema is walked; the runtime check on emitted samples is
// hasOnlyIdentifierKeys in the API. An unknown def type is a failure, not a skip, so a new zod construct cannot hide keys.
const KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_KEY_LENGTH = 64;
const MAX_KEYS = 64;

interface Def {
  type: string;
  shape?: Record<string, unknown>;
  element?: unknown;
  options?: unknown[];
  innerType?: unknown;
  in?: unknown;
  items?: unknown[];
  valueType?: unknown;
  getter?: () => unknown;
}
const LEAVES = new Set(['string', 'number', 'int', 'boolean', 'literal', 'enum', 'null', 'undefined', 'unknown', 'any', 'never', 'bigint', 'date', 'nan', 'custom', 'template_literal']);

function defOf(schema: unknown): Def {
  const def = (schema as { _zod?: { def?: Def } })._zod?.def;
  if (def === undefined) throw new Error('not a zod schema');
  return def;
}

function schemaKeyProblems(schema: unknown, path: string, seen: Set<unknown>, visited: { keys: number }): string[] {
  if (seen.has(schema)) return [];
  seen.add(schema);
  const def = defOf(schema);
  const problems: string[] = [];
  const walk = (child: unknown, at: string): void => void problems.push(...schemaKeyProblems(child, at, seen, visited));
  switch (def.type) {
    case 'object': {
      const keys = Object.keys(def.shape ?? {});
      visited.keys += keys.length;
      if (keys.length > MAX_KEYS) problems.push(`${path}: ${keys.length} keys`);
      for (const key of keys) {
        if (key.length > MAX_KEY_LENGTH || !KEY_PATTERN.test(key) || key === '__proto__') problems.push(`${path}.${key}: not an identifier of at most ${MAX_KEY_LENGTH}`);
        walk(def.shape?.[key], `${path}.${key}`);
      }
      return problems;
    }
    case 'array':
      walk(def.element, `${path}[]`);
      return problems;
    case 'union':
      (def.options ?? []).forEach((option, index) => walk(option, `${path}|${index}`));
      return problems;
    case 'optional':
    case 'nullable':
    case 'default':
    case 'prefault':
    case 'nonoptional':
    case 'readonly':
    case 'catch':
      walk(def.innerType, path);
      return problems;
    case 'pipe':
      walk(def.in, path);
      return problems;
    case 'tuple':
      (def.items ?? []).forEach((item, index) => walk(item, `${path}[${index}]`));
      return problems;
    case 'record':
      walk(def.valueType, `${path}{}`);
      return problems;
    case 'lazy':
      walk(def.getter?.(), path);
      return problems;
    default:
      if (!LEAVES.has(def.type)) problems.push(`${path}: unhandled zod type "${def.type}"`);
      return problems;
  }
}

describe('server -> agent messages stay inside what the agent bounded parser accepts', () => {
  it('every key of every ServerToAgent shape is an identifier of at most 64 characters, at most 64 keys per object', () => {
    const visited = { keys: 0 };
    expect(schemaKeyProblems(ServerToAgent, 'ServerToAgent', new Set(), visited)).toEqual([]);
    // the walk really went deep: a walker that stops at the union would pass vacuously
    expect(visited.keys).toBeGreaterThan(30);
  });
  it('the walker fails on a deliberately bad sample (a non-identifier key, a long key, too many keys, an unknown construct)', () => {
    const probe = (schema: unknown): string[] => schemaKeyProblems(schema, 'S', new Set(), { keys: 0 });
    expect(probe(z.object({ 'bad-key': z.string() }))).toHaveLength(1);
    expect(probe(z.object({ '1abc': z.string() }))).toHaveLength(1);
    expect(probe(z.object({ ['k'.repeat(65)]: z.string() }))).toHaveLength(1);
    expect(probe(z.object(Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`k${i}`, z.string()]))))).toHaveLength(1);
    expect(probe(z.object({ ok: z.array(z.union([z.object({ 'a b': z.int() }).nullable(), z.string()])) }))).toHaveLength(1);
    expect(probe(z.object({ ok: z.string(), fine_key_1: z.int() }))).toEqual([]);
    expect(probe(z.promise(z.string()))).toHaveLength(1);
  });
});

describe('push payloads', () => {
  const data = { incident_id: ID, number: '147', severity: 'critical', title: 'API down', env_id: ID, escalate_at: AT, action_token: 'one-time-token' };
  it('FCM data carries strings only and the one-time token for the actions', () => {
    expect(PushData.safeParse(data).success).toBe(true);
    expect(PushData.safeParse({ ...data, number: 147 }).success).toBe(false);
    expect(PushData.safeParse({ ...data, number: '0' }).success).toBe(false);
    expect(PushData.safeParse({ ...data, action_token: '' }).success).toBe(false);
    expect(PushData.safeParse({ ...data, escalate_at: undefined }).success).toBe(true);
  });
  it('APNs: critical interruption level and the action category', () => {
    const apns = { aps: { alert: { title: 'API down', body: 'INC-147' }, category: 'INCIDENT', 'interruption-level': 'critical' }, dozor: data };
    expect(ApnsPayload.safeParse(apns).success).toBe(true);
    expect(ApnsPayload.safeParse({ ...apns, aps: { ...apns.aps, category: 'OTHER' } }).success).toBe(false);
    expect(ApnsPayload.safeParse({ ...apns, aps: { ...apns.aps, 'interruption-level': 'loud' } }).success).toBe(false);
  });
});

describe('responses stay compatible with released mobile clients (additions are tolerated, requests are not)', () => {
  const incident = {
    id: ID, number: 147, env_id: ID, root_check_id: null, root_service_id: null, severity: 'critical', status: 'triggered', title: 'API down',
    started_at: AT, acked_at: null, acked_by: null, resolved_at: null, escalated: false, escalation_level: 0, manual: false, has_postmortem: false, last_notified_at: null, policy_id: null, escalate_at: null, ai_summary: null,
  };
  it('incident: an added field and an added nested field are ignored', () => {
    expect(Incident.safeParse(incident).success).toBe(true);
    expect(Incident.safeParse({ ...incident, mute_until: AT, ai_summary: { text: 'x', model: 'm' } }).success).toBe(true);
  });
  it('incident: a removed or retyped field is a break and is caught', () => {
    const without = { ...incident, title: undefined };
    expect(Incident.safeParse(without).success).toBe(false);
    expect(Incident.safeParse({ ...incident, number: '147' }).success).toBe(false);
  });
  it('me, login, session, public status', () => {
    const me = { id: ID, email: 'a@b.co', name: null, locale: 'ru', timezone: 'Europe/Moscow', mfa_enabled: false, created_at: AT };
    expect(Me.safeParse({ ...me, avatar_url: 'x' }).success).toBe(true);
    const user = { id: ID, email: 'a@b.co', name: 'A', locale: 'en', timezone: 'UTC' };
    expect(SessionResponse.safeParse({ user, tokens: { access_token: 'a', refresh_token: 'r', expires_in: 900, scope: 'x' }, extra: 1 }).success).toBe(true);
    expect(LoginResponse.safeParse({ mfa_required: true, mfa_ticket: 't', hint: 'totp' }).success).toBe(true);
    expect(LoginResponse.safeParse({ mfa_required: true }).success).toBe(false);
    expect(PublicStatus.safeParse({ state: 'operational', incidents: [], maintenance: [], updated_at: AT }).success).toBe(true);
  });
  it('requests are the opposite: an extra key is rejected', () => {
    expect(CreateServiceRequest.safeParse({ name: 'api', type: 'http', extra: 1 }).success).toBe(false);
    expect(CreateServiceRequest.safeParse({ name: 'api', type: 'kafka' }).success).toBe(true);
    expect(CreateServiceRequest.safeParse({ name: 'api', type: 'mysql' }).success).toBe(false);
    const svc = { id: ID, name: 'api', type: 'http', owner_team: null, managed_by: null, envs: [], deps: [], created_at: AT, brand_new: 1 };
    expect(Service.safeParse(svc).success).toBe(true);
  });
});
