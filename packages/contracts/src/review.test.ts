// Tests added for the independent review (T-024 rework): typed descriptors, open client parsing, value-preserving
// parsing, id-or-name ambiguity, agent protocol parsing, rules of the settings documents.
import { describe, expect, expectTypeOf, it } from 'vitest';
import { z } from 'zod';
import { parseConfigSync, SecretsDeliver, SECRET_DELIVERY_DECIDED, ServerToAgent } from './agent-protocol/index.ts';
import { AlertRulesRequest } from './alerting/index.ts';
import { authLogin, authOauthCallback } from './auth/index.ts';
import { CreateOrgRequest, InviteRequest, UpdateMemberRequest, orgsAudit, orgsExport } from './orgs/index.ts';
import { NameNotUuid, EnvKey, IanaTimeZone, MAX_FRACTION_DIGITS, OrgRef, PageQuery, Slug, Timestamp, hasUserinfo, isUuidShaped, text, toClient } from './common/index.ts';
import type { BodyOf, ParamsOf, ResponseOf } from './common/index.ts';
import { CreateDeployRequest } from './deploys/index.ts';
import { environmentsCopy } from './environments/index.ts';
import { Incident, incidentsAck, incidentsGet } from './incidents/index.ts';
import { CreateScheduleRequest, Timeline, TimelineQuery } from './oncall/index.ts';
import { GraphEdge, ServiceDep, SetDepsRequest } from './services/index.ts';
import { endpoints as ALL_ENDPOINT_LISTS } from './all-endpoints.ts';
import { SimulateRequest } from './policies/index.ts';
import { PublicComponent, SubscribeRequest } from './public/index.ts';
import { BaseUrl, CreateServiceRequest } from './services/index.ts';
import { CreateSecretRequest, MAX_SECRET_ENVS } from './secrets/index.ts';
import { checksResults } from './checks/index.ts';
import { LIMITS } from './common/index.ts';

const ALL_ENDPOINTS = ALL_ENDPOINT_LISTS;
const ID = '018f3b5e-7c1a-7b2c-8d3e-4f5a6b7c8d9e';
const AT = '2026-12-01T10:00:00+03:00';

describe('descriptors keep their literal id, method and path (one import gives a typed endpoint)', () => {
  it('types', () => {
    expectTypeOf(incidentsAck.id).toEqualTypeOf<'incidents.ack'>();
    expectTypeOf(incidentsAck.method).toEqualTypeOf<'POST'>();
    expectTypeOf(incidentsAck.path).toEqualTypeOf<'/api/v1/incidents/{id}/ack'>();
    expectTypeOf(incidentsGet.method).toEqualTypeOf<'GET'>();
    expectTypeOf<ParamsOf<typeof incidentsAck>>().toEqualTypeOf<{ id: string }>();
    expectTypeOf<BodyOf<typeof incidentsAck>>().toEqualTypeOf<{ source: 'web' | 'ios' | 'android' | 'telegram' }>();
    expectTypeOf<ResponseOf<typeof incidentsAck>['number']>().toBeNumber();
  });
  it('are plain values with the same literals at runtime', () => {
    expect(incidentsAck.id).toBe('incidents.ack');
    expect(incidentsAck.path).toBe('/api/v1/incidents/{id}/ack');
  });
});

describe('several responses per descriptor, binary export', () => {
  it('environment copy: 201 with the environment, 200 with the dry-run preview', () => {
    expect(environmentsCopy.responses.map((r) => r.status)).toEqual([201, 200]);
  });
  it('audit: json page and csv', () => {
    expect(orgsAudit.responses.map((r) => r.contentType)).toEqual(['application/json', 'text/csv']);
  });
  it('export is a binary zip', () => {
    expect(orgsExport.responses).toHaveLength(1);
    expect(orgsExport.responses[0]).toMatchObject({ contentType: 'application/zip', binary: true });
  });
});

describe('client-parse schemas are open, server-emit schemas are closed', () => {
  const incident = {
    id: ID, number: 147, env_id: ID, root_check_id: null, root_service_id: null, severity: 'critical', status: 'triggered', title: 'API down',
    started_at: AT, acked_at: null, acked_by: null, resolved_at: null, escalated: false, escalation_level: 0, manual: false, has_postmortem: false, last_notified_at: null, policy_id: null, escalate_at: null, ai_summary: null,
  };
  const client = toClient(Incident);
  it('an enum value the client does not know is kept, not failing the page', () => {
    const row = { ...incident, status: 'muted', severity: 'fatal' };
    expect(Incident.safeParse(row).success).toBe(false);
    const parsed = client.safeParse(row);
    expect(parsed.success).toBe(true);
    expect(parsed.data).toMatchObject({ status: 'muted', severity: 'fatal' });
  });
  it('has no upper bound and no refinement', () => {
    const row = { ...incident, title: 'x'.repeat(100_000), started_at: 'whenever' };
    expect(Incident.safeParse(row).success).toBe(false);
    expect(client.safeParse(row).success).toBe(true);
  });
  it('still rejects a missing or retyped field (a break is not hidden)', () => {
    expect(client.safeParse({ ...incident, number: '147' }).success).toBe(false);
    expect(client.safeParse({ ...incident, title: undefined }).success).toBe(false);
  });
  it('a discriminated union keeps an unknown variant', () => {
    const U = z.discriminatedUnion('kind', [z.object({ kind: z.literal('a'), x: z.int() })]);
    expect(U.safeParse({ kind: 'b', y: 1 }).success).toBe(false);
    expect(toClient(U).safeParse({ kind: 'b', y: 1 }).success).toBe(true);
    expect(toClient(U).safeParse({ kind: 'a', x: 'no' }).success).toBe(false);
  });
  it('refuses a schema kind it cannot translate instead of guessing', () => {
    expect(() => toClient(z.map(z.string(), z.string()))).toThrow(/unsupported/);
  });
});

describe('parsing does not change values', () => {
  it('a query integer is plain decimal digits: no space, sign, exponent, empty, hex, leading zero', () => {
    for (const bad of ['', ' 5', '5 ', '+5', '-5', '1e1', '0x10', '05', '5.0', '١٢']) expect(PageQuery.safeParse({ limit: bad }).success, JSON.stringify(bad)).toBe(false);
    expect(PageQuery.parse({ limit: '7' }).limit).toBe(7);
  });
  it('a response is never filled with a default', () => {
    expect(PageQuery.parse({}).limit).toBe(50); // a request: the default applies
    // while responses are plain objects: a missing field fails, it is not made up
    expect(Incident.safeParse({}).success).toBe(false);
  });
  it('urls are validated and kept exactly as sent', () => {
    const url = 'https://Example.com:443/a/../b?q=%7e#f';
    const parsed = CreateServiceRequest.parse({ name: 'api', type: 'http', envs: [{ env_id: ID, base_url: url, enabled: true }] });
    expect(parsed.envs?.[0]?.base_url).toBe(url);
  });
});

describe('strings and timestamps', () => {
  const nul = String.fromCharCode(0);
  const lone = String.fromCharCode(0xd800);
  it('text refuses NUL, lone surrogates, and (when it must not be empty) blank values', () => {
    const t = text(20, 1);
    expect(t.safeParse('ok').success).toBe(true);
    expect(t.safeParse(`a${nul}b`).success).toBe(false);
    expect(t.safeParse(`a${lone}`).success).toBe(false);
    expect(t.safeParse(`${lone}a`).success).toBe(false);
    expect(t.safeParse(`a${String.fromCodePoint(0x1f600)}`).success).toBe(true);
    for (const blank of ['', ' ', '   ', '\t', '\n ', ' ', ' ']) expect(t.safeParse(blank).success, JSON.stringify(blank)).toBe(false);
    expect(text(20).safeParse('').success).toBe(true); // an optional-length field may be empty
  });
  it('timestamps: year 1970..9999, at most 9 fraction digits, an offset', () => {
    expect(Timestamp.safeParse('1970-01-01T00:00:00Z').success).toBe(true);
    expect(Timestamp.safeParse('1969-12-31T23:59:59Z').success).toBe(false);
    expect(Timestamp.safeParse('9999-12-31T23:59:59Z').success).toBe(true);
    expect(Timestamp.safeParse('0000-01-01T00:00:00Z').success).toBe(false);
    expect(Timestamp.safeParse('2026-12-01T10:00:00.123456789Z').success).toBe(true);
    expect(MAX_FRACTION_DIGITS).toBe(9);
    expect(Timestamp.safeParse('2026-12-01T10:00:00.1234567891Z').success).toBe(false);
    expect(Timestamp.safeParse('2026-12-01T10:00:00.' + '1'.repeat(200) + 'Z').success).toBe(false);
    expect(Timestamp.safeParse('2026-02-30T10:00:00Z').success).toBe(false);
  });
  it('time zones use one schema everywhere', () => {
    expect(IanaTimeZone.safeParse('Europe/Moscow').success).toBe(true);
    expect(IanaTimeZone.safeParse('Mars/Base').success).toBe(false);
    expect(IanaTimeZone.safeParse(' ').success).toBe(false);
  });
});

describe('a name that could be an id is refused where an id is also accepted', () => {
  const uuid = '018F3B5E-7C1A-7B2C-8D3E-4F5A6B7C8D9E';
  it('slugs and keys', () => {
    expect(isUuidShaped(uuid)).toBe(true);
    expect(Slug.safeParse(uuid.toLowerCase()).success).toBe(false);
    expect(Slug.safeParse(uuid).success).toBe(false);
    expect(EnvKey.safeParse(ID).success).toBe(false);
    expect(EnvKey.safeParse('stage').success).toBe(true);
    expect(OrgRef.safeParse(ID).success).toBe(true);
  });
  it('service names in a deploy and in a service', () => {
    const base = { env: 'production', version: '1.0', deployed_by: 'ci' };
    expect(CreateDeployRequest.safeParse({ ...base, service: 'company-api' }).success).toBe(true);
    expect(CreateDeployRequest.safeParse({ ...base, service: ID }).success).toBe(true); // an id
    expect(CreateDeployRequest.safeParse({ ...base, service: uuid.replace('7C1A', 'zzzz') }).success).toBe(true); // not uuid-shaped: a name
    expect(CreateServiceRequest.safeParse({ name: ID, type: 'http' }).success).toBe(false);
    // in a union with the id the uuid-shaped value is read as an id, so the name schema is checked on its own
    expect(NameNotUuid.safeParse(ID).success).toBe(false);
    expect(NameNotUuid.safeParse('company-api').success).toBe(true);
  });
});

describe('urls and connection strings carry no credentials', () => {
  it('hasUserinfo', () => {
    for (const u of ['https://u:p@h/x', 'https://u@h', 'postgres://u:p@h/db', 'amqp://guest:guest@mq']) expect(hasUserinfo(u), u).toBe(true);
    for (const u of ['https://h/x', 'https://h/a@b', 'https://h?x=a@b', 'h:5432']) expect(hasUserinfo(u), u).toBe(false);
  });
  it('a service address is a host or an http(s) url, never a connection string', () => {
    for (const u of ['https://api.example.com', 'api.example.com:8080', '10.0.0.1']) expect(BaseUrl.safeParse(u).success, u).toBe(true);
    for (const u of ['postgres://db/app', 'redis://r:6379', 'amqps://mq', 'https://u:p@api.example.com', 'https://u@api.example.com']) expect(BaseUrl.safeParse(u).success, u).toBe(false);
  });
});

describe('login: the OAuth callback may answer mfa_required, and the MFA step carries a ticket', () => {
  it('both sign-in answers accept the second-factor challenge', () => {
    const challenge = { mfa_required: true, mfa_ticket: 'abc' };
    expect(authLogin.response.safeParse(challenge).success).toBe(true);
    expect(authOauthCallback.response.safeParse(challenge).success).toBe(true);
    expect(authOauthCallback.response.safeParse({ mfa_required: true }).success).toBe(false);
  });
});

describe('agent protocol', () => {
  const check = {
    id: ID, env_ids: [ID], targets: [{ env_id: ID, base_url: 'https://api.example.com' }], interval_s: 30, timeout_ms: 5000,
    kind: 'http', config: { method: 'GET', path: '/health', expect: { status: 200 } },
  };
  it('a check carries the resolved address of each environment and its environment ids', () => {
    expect(ServerToAgent.safeParse({ type: 'config.sync', checks: [check], secrets_needed: [] }).success).toBe(true);
    expect(ServerToAgent.safeParse({ type: 'config.sync', checks: [{ ...check, targets: undefined }], secrets_needed: [] }).success).toBe(false);
  });
  it('a heartbeat is never sent to an agent', () => {
    const hb = { ...check, kind: 'heartbeat', config: { cron: '0 2 * * *', tz: 'UTC', grace_min: 15 } };
    expect(ServerToAgent.safeParse({ type: 'config.sync', checks: [hb], secrets_needed: [] }).success).toBe(false);
  });
  it('config.sync is read item by item: an unknown kind is skipped and reported, the rest is kept', () => {
    const raw = {
      type: 'config.sync',
      checks: [check, { ...check, kind: 'mongodb', config: { x: 1 } }, { ...check, kind: 'tcp', config: { host: 'h' } }, 'junk', null],
      secrets_needed: [{ name: 'pw', env_id: null }],
      added_later: true,
    };
    const parsed = parseConfigSync(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.checks.map((c) => c.kind)).toEqual(['http']);
    expect(parsed.skipped).toEqual([
      { index: 1, kind: 'mongodb', reason: 'unknown_kind' },
      { index: 2, kind: 'tcp', reason: 'invalid' },
      { index: 3, kind: null, reason: 'unknown_kind' },
      { index: 4, kind: null, reason: 'unknown_kind' },
    ]);
    expect(parsed.secretsNeeded).toEqual([{ name: 'pw', env_id: null }]);
  });
  it('a broken envelope is rejected as a whole', () => {
    expect(parseConfigSync({ type: 'config.sync', checks: 'no', secrets_needed: [] }).ok).toBe(false);
    expect(parseConfigSync({ type: 'other', checks: [], secrets_needed: [] }).ok).toBe(false);
    expect(parseConfigSync(null).ok).toBe(false);
  });
  it('secret delivery is a separate, explicit message that is not yet part of the protocol', () => {
    expect(SECRET_DELIVERY_DECIDED).toBe(false);
    expect(SecretsDeliver.safeParse({ type: 'secrets.deliver', secrets: [{ name: 'pw', env_id: null, value: 'v' }] }).success).toBe(true);
    expect(ServerToAgent.safeParse({ type: 'secrets.deliver', secrets: [] }).success).toBe(false);
  });
});

describe('alert rules', () => {
  const rules = { flap_n: 2, flap_m: 3, min_locations: 2, cooldown_warning_min: 15, cooldown_critical_min: 5, orphan_close_days: 7, max_open_days: null, thresholds: { node: { disk: { warning: 80, critical: 95 }, mem: { warning: 85, critical: 95 } } } };
  const doc = (over: object = {}, overrides: unknown[] = []): unknown => ({ defaults: { ...rules, ...over }, overrides });
  it('accepts several metrics for a kind', () => {
    expect(AlertRulesRequest.safeParse(doc()).success).toBe(true);
  });
  it('flap_n must not exceed flap_m, also inside an override', () => {
    expect(AlertRulesRequest.safeParse(doc({ flap_n: 4, flap_m: 3 })).success).toBe(false);
    expect(AlertRulesRequest.safeParse(doc({}, [{ env_id: ID, rules: { flap_n: 5, flap_m: 2 } }])).success).toBe(false);
    expect(AlertRulesRequest.safeParse(doc({}, [{ env_id: ID, rules: { flap_n: 2 } }])).success).toBe(true);
  });
  it('one override per environment', () => {
    const other = '018f3b5e-7c1a-7b2c-8d3e-4f5a6b7c8d9f';
    expect(AlertRulesRequest.safeParse(doc({}, [{ env_id: ID, rules: {} }, { env_id: ID, rules: {} }])).success).toBe(false);
    expect(AlertRulesRequest.safeParse(doc({}, [{ env_id: ID, rules: {} }, { env_id: other, rules: {} }])).success).toBe(true);
  });
  it('thresholds are keyed by known check kinds only', () => {
    expect(AlertRulesRequest.safeParse(doc({ thresholds: { mysql: { x: { warning: 1, critical: 2 } } } })).success).toBe(false);
  });
});

describe('public status page', () => {
  it('subscribe is a union by type with the value that type needs', () => {
    expect(SubscribeRequest.safeParse({ type: 'email', value: 'a@b.co', component_ids: [] }).success).toBe(true);
    expect(SubscribeRequest.safeParse({ type: 'email', value: 'not-an-email', component_ids: [] }).success).toBe(false);
    expect(SubscribeRequest.safeParse({ type: 'webhook', value: 'https://hooks.example.com/x', component_ids: [] }).success).toBe(true);
    expect(SubscribeRequest.safeParse({ type: 'webhook', value: 'https://u:p@hooks.example.com/x', component_ids: [] }).success).toBe(false);
    expect(SubscribeRequest.safeParse({ type: 'rss', component_ids: [ID] }).success).toBe(true);
    expect(SubscribeRequest.safeParse({ type: 'rss', value: 'x', component_ids: [] }).success).toBe(false);
    expect(SubscribeRequest.safeParse({ type: 'sms', value: '1', component_ids: [] }).success).toBe(false);
  });
  it('components have ids', () => {
    expect(PublicComponent.safeParse({ id: ID, name: 'API', state: 'operational', uptime_90d: 99.9, days: [] }).success).toBe(true);
    expect(PublicComponent.safeParse({ name: 'API', state: 'operational', uptime_90d: 99.9, days: [] }).success).toBe(false);
  });
});

describe('on-call timeline', () => {
  it('allows nobody on call with the reason, and uses the source names of core (override | layer)', () => {
    const seg = { starts_at: AT, ends_at: '2026-12-02T10:00:00+03:00' };
    const ok = (s: object): boolean => Timeline.safeParse({ layers: [{ layer_id: ID, kind: 'primary', segments: [{ ...seg, ...s }] }] }).success;
    expect(ok({ user_id: ID, source: 'layer' })).toBe(true);
    expect(ok({ user_id: ID, source: 'override' })).toBe(true);
    expect(ok({ user_id: null, source: 'layer', nobody: 'all_on_vacation' })).toBe(true);
    expect(ok({ user_id: null, source: 'layer', nobody: 'invalid_schedule' })).toBe(true);
    expect(ok({ user_id: ID, source: 'rotation' })).toBe(false);
    expect(ok({ user_id: null, source: 'layer', nobody: 'asleep' })).toBe(false);
  });
  it('the range is at most 731 days, exactly', () => {
    const from = '2026-01-01T00:00:00Z';
    const at = (days: number): string => new Date(Date.parse(from) + days * 86_400_000).toISOString();
    expect(TimelineQuery.safeParse({ from, to: at(LIMITS.timelineRangeDays) }).success).toBe(true);
    expect(TimelineQuery.safeParse({ from, to: at(LIMITS.timelineRangeDays) .replace('T00:00:00.000Z', 'T00:00:01Z') }).success).toBe(false);
    expect(TimelineQuery.safeParse({ from, to: from }).success).toBe(false);
  });
});

describe('organisations, members, policies', () => {
  const env = (key: string): object => ({ name: key, key });
  const org = (environments: object[]): boolean => CreateOrgRequest.safeParse({ name: 'CompanyApp', region: 'ru', timezone: 'Europe/Moscow', environments }).success;
  it('production is mandatory and keys are unique', () => {
    expect(org([env('production'), env('stage')])).toBe(true);
    expect(org([env('stage')])).toBe(false);
    expect(org([env('production'), env('production')])).toBe(false);
    expect(org([])).toBe(false);
  });
  it('the owner is assigned neither by an invite nor by a role change', () => {
    expect(InviteRequest.safeParse({ email: 'a@b.co', role: 'engineer' }).success).toBe(true);
    expect(InviteRequest.safeParse({ email: 'a@b.co', role: 'owner' }).success).toBe(false);
    expect(UpdateMemberRequest.safeParse({ role: 'owner' }).success).toBe(false);
    expect(UpdateMemberRequest.safeParse({ role: 'admin' }).success).toBe(true);
  });
  it('simulate may omit start_at', () => {
    expect(SimulateRequest.safeParse({}).success).toBe(true);
    expect(SimulateRequest.safeParse({ start_at: AT }).success).toBe(true);
  });
});

describe('caps are computed from limits that really occur; lists that can grow are paged', () => {
  it('a secret has a value per environment plus the default', () => {
    expect(MAX_SECRET_ENVS).toBe(LIMITS.environments + 1);
  });
  it('incident events and check results are paged', () => {
    expect(incidentsGet.query.safeParse({ events_cursor: 'c', events_limit: '50' }).success).toBe(true);
    expect(incidentsGet.query.safeParse({ events_limit: '201' }).success).toBe(false);
    expect(checksResults.query.safeParse({ cursor: 'c', limit: '100' }).success).toBe(true);
    expect(checksResults.query.safeParse({ limit: '201' }).success).toBe(false);
    expect(z.safeParse(checksResults.response, { step: null, points: [] }).success).toBe(false); // next_cursor is part of the page
    expect(z.safeParse(checksResults.response, { step: null, next_cursor: null, points: [] }).success).toBe(true);
  });
});

describe('schedules (Q-32) and dependency edges (Q-39)', () => {
  const layer = { kind: 'primary', rotation_days: 7, members: [ID], offset_days: 0, restrictions: null };
  const schedule = (over: object): boolean =>
    CreateScheduleRequest.safeParse({ name: 'Backend', team: null, timezone: 'Europe/Moscow', anchor_date: '2026-12-07', handoff_dow: 1, handoff_time: '10:00', layers: [layer], ...over }).success;
  it('needs a calendar anchor date', () => {
    expect(schedule({})).toBe(true);
    for (const d of ['2026-02-30', '2026-12-7', '2026-12-07T00:00:00Z', '1969-12-31', '', '2026/12/07']) expect(schedule({ anchor_date: d }), d).toBe(false);
    expect(CreateScheduleRequest.safeParse({ name: 'x', team: null, timezone: 'UTC', handoff_dow: 1, handoff_time: '10:00', layers: [layer] }).success).toBe(false);
  });
  it('the handover weekday is ISO 1..7', () => {
    expect(schedule({ handoff_dow: 7 })).toBe(true);
    expect(schedule({ handoff_dow: 0 })).toBe(false);
    expect(schedule({ handoff_dow: 8 })).toBe(false);
  });
  it('edges say whether they are confirmed', () => {
    expect(ServiceDep.safeParse({ depends_on_id: ID, source: 'traffic', confirmed: false }).success).toBe(true);
    expect(ServiceDep.safeParse({ depends_on_id: ID, source: 'traffic' }).success).toBe(false);
    expect(GraphEdge.safeParse({ from: ID, to: ID, source: 'manual', confirmed: true }).success).toBe(true);
    expect(SetDepsRequest.safeParse([{ depends_on_id: ID, confirmed: true }, { depends_on_id: ID }]).success).toBe(true);
  });
});

describe('minimal role per endpoint', () => {
  const find = (id: string): { minRole: string | null } | undefined => ALL_ENDPOINTS.find((e) => e.id === id);
  it('owner only: export; owner and admin: audit, environments, agents, imports, secrets, members; engineer: incident actions, checks; the rest viewer', () => {
    expect(find('orgs.export')?.minRole).toBe('owner');
    for (const id of ['orgs.audit', 'orgs.update', 'environments.create', 'agents.create', 'imports.apply', 'secrets.list', 'orgs.members.update', 'statusPages.verifyDomain']) expect(find(id)?.minRole, id).toBe('admin');
    for (const id of ['incidents.ack', 'checks.create', 'checks.test', 'deploys.create', 'maintenance.create', 'incidents.postmortem.put', 'slos.create']) expect(find(id)?.minRole, id).toBe('engineer');
    for (const id of ['incidents.list', 'services.list', 'agents.list', 'orgs.get']) expect(find(id)?.minRole, id).toBe('viewer');
    expect(find('me.get')?.minRole).toBe('user');
  });
  it('public, agent-gateway and path-token endpoints have no user role', () => {
    for (const id of ['auth.login', 'heartbeat.ping', 'public.status', 'invites.accept']) expect(find(id)?.minRole, id).toBeNull();
  });
});

describe('a secret value is measured in bytes of UTF-8 (as @dozor/crypto)', () => {
  const body = (value: string): boolean => CreateSecretRequest.safeParse({ name: 'pw', type: 'password', values: [{ env_id: null, value }] }).success;
  it('65,536 bytes fit, one more does not, also for multi-byte characters', () => {
    expect(body('a'.repeat(65_536))).toBe(true);
    expect(body('a'.repeat(65_537))).toBe(false);
    expect(body('\u00e9'.repeat(32_768))).toBe(true); // 2 bytes each: 65,536 bytes
    expect(body('\u00e9'.repeat(32_769))).toBe(false); // 65,538 bytes, only 32,769 characters
    expect(body('\u20ac'.repeat(21_846))).toBe(false); // 3 bytes each
  });
  it('refuses empty and lone surrogates, allows a surrogate pair', () => {
    expect(body('')).toBe(false);
    expect(body(String.fromCharCode(0xd800))).toBe(false);
    expect(body(`a${String.fromCharCode(0xdc00)}`)).toBe(false);
    expect(body(String.fromCodePoint(0x1f511))).toBe(true);
  });
  it('the same rule holds for the value in a secrets.deliver message', () => {
    const msg = (value: string): boolean => SecretsDeliver.safeParse({ type: 'secrets.deliver', secrets: [{ name: 'pw', env_id: null, value }] }).success;
    expect(msg('\u00e9'.repeat(32_769))).toBe(false);
    expect(msg('ok')).toBe(true);
  });
});
