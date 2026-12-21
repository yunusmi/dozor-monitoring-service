// T-167: S2, S3, S5 and K6 through the real client against the contract (wire.test-utils.ts), and the checks of that helper itself.
import { ErrorResponse } from '@dozor/contracts/common';
import { endpoints as checkEndpoints } from '@dozor/contracts/checks';
import { endpoints as serviceEndpoints } from '@dozor/contracts/services';
import { afterEach, describe, expect, it } from 'vitest';
import { createHttpServicesSource } from './source';
import { contractServer, type ContractServer, type WireCall, type WireReply } from './wire.test-utils';

const ENDPOINTS = [...serviceEndpoints, ...checkEndpoints];
const PROD = '00000000-0000-4000-8000-0000000000e1';
const SVC = '00000000-0000-4000-8000-000000000a01';
const SVC2 = '00000000-0000-4000-8000-000000000a02';
const CHECK = '00000000-0000-4000-8000-000000000c01';
const AT = '2026-11-01T10:00:00.000Z';
const service = (id: string, name: string) => ({ id, name, type: 'http', owner_team: null, managed_by: null, envs: [{ env_id: PROD, base_url: 'https://gateway.example.com', enabled: true }], deps: [], created_at: AT });
const httpCheck = { id: CHECK, service_id: SVC, kind: 'http', config: { method: 'GET', path: '/health', expect: { status: 200 } }, interval_s: 30, timeout_ms: 5000, severity: 'critical', run_from: ['fra', 'hel'], env_ids: null, flap_n: 2, flap_m: 3, min_locations: 2, created_at: AT, updated_at: AT };

let server: ContractServer | null = null;
function open(answer: (call: WireCall) => WireReply) {
  server = contractServer(ENDPOINTS, ErrorResponse, answer);
  return { source: createHttpServicesSource(server.api), calls: server.calls };
}
afterEach(() => {
  expect(server?.problems ?? []).toEqual([]);
  server = null;
});
const signal = () => new AbortController().signal;

describe('the contract server catches what the API would refuse', () => {
  const run = async (send: (api: ContractServer['api']) => Promise<unknown>, reply: WireReply = { body: [] }): Promise<string[]> => {
    const own = contractServer(ENDPOINTS, ErrorResponse, () => reply);
    await send(own.api).catch(() => undefined);
    return own.problems;
  };
  it('a path, a query, a body or a fixture outside the contract is a problem', async () => {
    expect(await run((api) => api.request({ path: '/servicez', parse: () => null }))).toEqual(['GET /servicez: no endpoint of the contract']);
    expect(await run((api) => api.request({ path: '/services/not-an-id', parse: () => null }))).toEqual(['GET /services/not-an-id: no endpoint of the contract']);
    expect(await run((api) => api.request({ path: `/services/${SVC}/checks`, query: { env: PROD, page: 2 }, parse: () => null }))).toEqual([expect.stringContaining('checks.list: query')]);
    expect(await run((api) => api.request({ method: 'PATCH', path: `/services/${SVC}`, body: { type: 'redis' }, parse: () => null }), { body: service(SVC, 'x') })).toEqual([expect.stringContaining('services.update: body')]);
    expect(await run((api) => api.request({ path: `/services/${SVC}`, parse: () => null }), { body: { id: SVC } })).toEqual([expect.stringContaining('services.get: the fixture does not match')]);
    expect(await run((api) => api.request({ path: `/services/${SVC}`, parse: () => null }), { status: 409, error: { code: 'no_such_code', message: 'x' } })).toEqual([expect.stringContaining('the error fixture')]);
  });
  it('a 204 with a body, or a status the endpoint does not answer, is a problem', async () => {
    expect(await run((api) => api.request({ method: 'DELETE', path: `/services/${SVC}`, parse: () => null }), { status: 204, body: {} })).toEqual([expect.stringContaining('services.delete: the fixture')]);
    expect(await run((api) => api.request({ path: `/services/${SVC}`, parse: () => null }), { status: 201, body: service(SVC, 'x') })).toEqual(['services.get: 201 is not an answer of the contract']);
  });
});

describe('the services screens speak the contract', () => {
  it('S2 reads every page of GET /services with the contract limit and the environment', async () => {
    const pages: WireReply[] = [{ body: { items: [service(SVC, 'gateway')], next_cursor: 'c2' } }, { body: { items: [service(SVC2, 'billing')], next_cursor: null } }];
    const { source, calls } = open(() => pages.shift() ?? { body: { items: [], next_cursor: null } });
    const rows = await source.list(PROD, signal());
    expect(rows.map((r) => [r.name, r.summary])).toEqual([['gateway', null], ['billing', null]]);
    expect(calls.map((c) => c.query)).toEqual([{ limit: '200', env: PROD }, { limit: '200', cursor: 'c2', env: PROD }]);
  });

  it('S3 reads the service, its checks of the environment and a page of K6', async () => {
    const { source, calls } = open((call) => {
      if (call.endpoint === 'services.get') return { body: service(SVC, 'gateway') };
      if (call.endpoint === 'checks.list') return { body: [httpCheck] };
      return { body: { service_id: SVC, env_ids: [PROD], from: '2026-10-01T00:00:00.000Z', to: '2026-12-31T00:00:00.000Z', uptime: 99.5, days: [{ date: '2026-12-30', state: 'up', uptime: 100, partial: false }], items: [], next_cursor: null } };
    });
    expect((await source.get(SVC, signal())).name).toBe('gateway');
    const [check] = await source.checks(SVC, PROD, signal());
    expect(check).toMatchObject({ id: CHECK, kind: 'http', runFrom: ['fra', 'hel'], http: { method: 'GET', path: '/health', status: '200' }, stats: null });
    const page = await source.history(SVC, PROD, null, signal());
    expect(page).toMatchObject({ uptime: 99.5, items: [], next: null });
    expect(calls.map((c) => [c.endpoint, c.query])).toEqual([
      ['services.get', {}],
      ['checks.list', { env: PROD }],
      ['services.history', { limit: '20', env: PROD }],
    ]);
  });

  it('S5 creates with the action key; the live address probe is a TCP test that needs no service', async () => {
    const { source, calls } = open((call) =>
      call.endpoint === 'checks.test'
        ? { status: 200, body: { ok: true, status: null, latency_ms: 12, phases: { dns: 1, tcp: 11, tls: null, ttfb: null }, body_preview: null, assertions: [], error: null } }
        : { body: service(SVC, 'gateway') },
    );
    await source.create({ name: 'gateway', type: 'http', owner_team: null, envs: [{ env_id: PROD, base_url: 'https://gateway.example.com', enabled: true }] }, 'create-key-0001');
    await source.update(SVC, { name: 'gateway-2' });
    const probe = await source.probe({ kind: 'tcp', config: { host: 'gateway.example.com', port: 443 }, env_id: PROD, run_from: 'fra' }, signal());
    expect(probe.ok).toBe(true);
    expect(calls.map((c) => [c.endpoint, c.idempotencyKey === null ? null : 'key'])).toEqual([['services.create', 'key'], ['services.update', null], ['checks.test', 'key']]);
  });

  it('a taken name is 409 conflict on body.name', async () => {
    const { source } = open(() => ({ status: 409, error: { code: 'conflict', message: 'a service with this name exists', field: 'body.name' } }));
    await expect(source.create({ name: 'gateway', type: 'http', envs: [] }, 'create-key-0002')).rejects.toMatchObject({ code: 'conflict', field: 'body.name' });
  });
});
