// T-167: S4, G1 and K1 through the real client against the contract (features/services/wire.test-utils.ts).
import { endpoints as agentEndpoints } from '@dozor/contracts/agents';
import { ErrorResponse } from '@dozor/contracts/common';
import { endpoints as checkEndpoints } from '@dozor/contracts/checks';
import { endpoints as secretEndpoints } from '@dozor/contracts/secrets';
import { endpoints as serviceEndpoints } from '@dozor/contracts/services';
import { afterEach, describe, expect, it } from 'vitest';
import { contractServer, type ContractServer, type WireCall, type WireReply } from '../services/wire.test-utils';
import { createHttpAllChecksSource, loadAllChecks } from './allSource';
import { build, newDraft, testBody } from './model';
import { createHttpServicePickSource } from './pick';
import { createHttpCheckFormSource } from './source';

const PROD = '00000000-0000-4000-8000-0000000000e1';
const SVC = '00000000-0000-4000-8000-000000000a01';
const AGENT = '00000000-0000-4000-8000-000000000b01';
const CHECK = '00000000-0000-4000-8000-000000000c01';
const SECRET = '00000000-0000-4000-8000-000000000d01';
const AT = '2026-11-01T10:00:00.000Z';
const service = { id: SVC, name: 'gateway', type: 'http', owner_team: null, managed_by: null, envs: [{ env_id: PROD, base_url: 'https://gateway.example.com', enabled: true }], deps: [], created_at: AT };
const check = { id: CHECK, service_id: SVC, kind: 'http', config: { method: 'GET', path: '/health', expect: { status: 200 } }, interval_s: 30, timeout_ms: 5000, severity: 'critical', run_from: ['fra', 'hel'], env_ids: null, flap_n: 2, flap_m: 3, min_locations: 2, created_at: AT, updated_at: AT };
const passed = { ok: true, status: 200, latency_ms: 84, phases: { dns: 4, tcp: 11, tls: 23, ttfb: 46 }, body_preview: '{"status":"ok"}', assertions: [{ name: 'status = 200', ok: true }], error: null };

let server: ContractServer | null = null;
function open(answer: (call: WireCall) => WireReply) {
  server = contractServer([...serviceEndpoints, ...checkEndpoints, ...agentEndpoints, ...secretEndpoints], ErrorResponse, answer);
  return { api: server.api, calls: server.calls };
}
afterEach(() => {
  expect(server?.problems ?? []).toEqual([]);
  server = null;
});
const signal = () => new AbortController().signal;

function answer(call: WireCall): WireReply {
  switch (call.endpoint) {
    case 'services.get': return { body: service };
    case 'services.list': return { body: { items: [service], next_cursor: null } };
    case 'agents.list': return { body: [{ id: AGENT, name: 'acme-dc-1', version: '1.0.0', env_ids: [PROD], last_seen_at: AT, ip: null, status: 'online' }] };
    case 'secrets.list': return { body: [{ id: SECRET, name: 'gateway-health-token', type: 'token', used_by: [], value_env_ids: [null], updated_at: AT }] };
    case 'checks.test': return { status: 200, body: passed };
    case 'checks.list': return { body: [check] };
    case 'checks.results': return { body: { step: null, next_cursor: null, points: [{ time: AT, env_id: PROD, location: 'fra', ok: true, outcome: 'ok', latency_ms: 12, status: 200, error: null }] } };
    default: return { body: check };
  }
}

describe('the check form speaks the contract', () => {
  it('reads the service, the agents and the secrets; tests with the service; creates and edits', async () => {
    const { api, calls } = open(answer);
    const source = createHttpCheckFormSource(api);
    const info = await source.service(SVC, signal());
    expect(info.envs).toEqual([{ envId: PROD, baseUrl: 'https://gateway.example.com', enabled: true }]);
    expect(await source.agents(signal())).toEqual([{ id: AGENT, name: 'acme-dc-1', envIds: [PROD], online: true }]);
    expect(await source.secrets(signal())).toEqual([{ name: 'gateway-health-token', type: 'token' }]);

    // the bodies the form builds, as it sends them
    const built = build({ ...newDraft('http', info, { timezone: 'UTC' }, ['fra']), envIds: [PROD] }, info, { nowMs: Date.parse(AT), timezone: 'UTC' });
    if (built.body === null) throw new Error('the draft is valid');
    const test = testBody(built.body, SVC, PROD, 'fra');
    expect((await source.test(test, signal())).ok).toBe(true);
    expect((await source.create(SVC, built.body, 'create-key-0001')).id).toBe(CHECK);
    expect((await source.check(CHECK, signal())).kind).toBe('http');
    await source.update(CHECK, { kind: 'http', severity: 'warning' });
    const latest = await source.latest(CHECK, PROD, signal(), ['fra']);
    expect(latest.result).not.toBeNull();

    expect(calls.map((c) => c.endpoint)).toEqual(['services.get', 'agents.list', 'secrets.list', 'checks.test', 'checks.create', 'checks.get', 'checks.update', 'checks.results']);
    expect(calls[3]?.body).toMatchObject({ kind: 'http', service_id: SVC, env_id: PROD, run_from: 'fra' });
    expect(calls[4]).toMatchObject({ params: { id: SVC }, idempotencyKey: 'create-key-0001' });
    expect(calls[7]?.query).toMatchObject({ env: PROD, limit: '50' });
  });

  it('T-389: K1 deletes the saved check with DELETE /checks/{id} (204, no key); a 404 comes back as "not found"', async () => {
    const replies: WireReply[] = [{ status: 204 }, { status: 404, error: { code: 'not_found', message: 'not found' } }];
    const { api, calls } = open(() => replies.shift() ?? { status: 500, error: { code: 'internal', message: 'x' } });
    const source = createHttpCheckFormSource(api);
    await expect(source.remove(CHECK)).resolves.toBeUndefined();
    await expect(source.remove(CHECK)).rejects.toMatchObject({ code: 'not_found', status: 404 });
    expect(calls.map((c) => [c.endpoint, c.method, c.params, c.idempotencyKey])).toEqual([
      ['checks.delete', 'DELETE', { id: CHECK }, null],
      ['checks.delete', 'DELETE', { id: CHECK }, null],
    ]);
  });

  it('the refusals of a test come back as the API sends them', async () => {
    const replies: WireReply[] = [
      { status: 400, error: { code: 'validation_failed', message: 'an HTTP check is tested against the address of its service', field: 'body.service_id' } },
      // T-410: an agent run is refused on its agent (another company), its environment, or a secret with no value there
      { status: 400, error: { code: 'validation_failed', message: 'not an agent of this company', field: 'body.run_from' } },
      { status: 400, error: { code: 'validation_failed', message: 'the agent does not run checks in this environment', field: 'body.env_id' } },
      { status: 400, error: { code: 'validation_failed', message: 'the secret has no value for this environment', field: 'body.config.password.secret' } },
    ];
    const { api } = open(() => replies.shift() ?? { status: 500, error: { code: 'internal', message: 'x' } });
    const source = createHttpCheckFormSource(api);
    const body = { kind: 'tcp', config: { host: 'db.example.com', port: 5432 }, service_id: SVC, env_id: PROD, run_from: `agent:${AGENT}` };
    await expect(source.test(body, signal())).rejects.toMatchObject({ code: 'validation_failed', field: 'body.service_id' });
    await expect(source.test(body, signal())).rejects.toMatchObject({ status: 400, code: 'validation_failed', field: 'body.run_from' });
    await expect(source.test(body, signal())).rejects.toMatchObject({ status: 400, code: 'validation_failed', field: 'body.env_id' });
    await expect(source.test(body, signal())).rejects.toMatchObject({ status: 400, code: 'validation_failed', field: 'body.config.password.secret' });
  });

  it('T-419: an agent run answers 200 with the usual test result; a failure carries its code in error', async () => {
    const replies: WireReply[] = [
      { body: { ok: false, status: null, latency_ms: null, phases: { dns: null, tcp: null, tls: null, ttfb: null }, body_preview: null, assertions: [], error: 'agent_offline' } },
    ];
    const { api, calls } = open(() => replies.shift() ?? { status: 500, error: { code: 'internal', message: 'x' } });
    const body = { kind: 'tcp', config: { host: 'db.example.com', port: 5432 }, service_id: SVC, env_id: PROD, run_from: `agent:${AGENT}` };
    expect(await createHttpCheckFormSource(api).test(body, signal())).toMatchObject({ ok: false, error: 'agent_offline' });
    expect(calls[0]).toMatchObject({ endpoint: 'checks.test', body: { run_from: `agent:${AGENT}` } });
  });
});

describe('G1 composes the list from the contract', () => {
  it('every page of the services of the environment, then the checks of each', async () => {
    const { api, calls } = open(answer);
    const all = await loadAllChecks(createHttpAllChecksSource(api), PROD, signal());
    expect(all.items.map((i) => [i.service.name, i.check.id, i.check.stats])).toEqual([['gateway', CHECK, null]]);
    expect(calls.map((c) => [c.endpoint, c.query])).toEqual([
      ['services.list', { limit: '200', env: PROD }],
      ['checks.list', { env: PROD }],
    ]);
  });
});

describe('T-390: the service picker of /checks/new reads the contract', () => {
  it('every page of every service, in no environment, with the environments each lives in', async () => {
    const other = { ...service, id: '00000000-0000-4000-8000-000000000a02', name: 'auth', envs: [] };
    const pages: WireReply[] = [{ body: { items: [service], next_cursor: 'page-2' } }, { body: { items: [other], next_cursor: null } }];
    const { api, calls } = open(() => pages.shift() ?? { status: 500, error: { code: 'internal', message: 'x' } });
    expect(await createHttpServicePickSource(api).services(signal())).toEqual([
      { id: SVC, name: 'gateway', envIds: [PROD] },
      { id: '00000000-0000-4000-8000-000000000a02', name: 'auth', envIds: [] },
    ]);
    expect(calls.map((c) => [c.endpoint, c.query])).toEqual([
      ['services.list', { limit: '200' }],
      ['services.list', { limit: '200', cursor: 'page-2' }],
    ]);
  });
});
