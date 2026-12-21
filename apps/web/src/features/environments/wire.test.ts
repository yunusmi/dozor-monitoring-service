// T-167: the HTTP source of S1 against the API as served: the contract endpoints of @dozor/contracts/environments and the endpoints
// the API still serves from its local descriptors (apps/api/src/modules/services/descriptors.ts, TODO-contracts there), mirrored here
// with the same schemas. Requests and fixtures are both checked (wire.test-utils.ts).
import { ErrorResponse, LIMITS, NONE, NoContent, Timestamp, USER, defineEndpoint, list } from '@dozor/contracts/common';
import { CreateEnvironmentRequest, Environment, endpoints, environmentsCopy } from '@dozor/contracts/environments';
import { afterEach, describe, expect, it } from 'vitest';
import { contractServer, type ContractServer, type WireCall, type WireReply } from '../services/wire.test-utils';
import { createHttpEnvironmentsSource } from './source';
import { readInUse, readServerProblem } from './useEnvironments';

// `{id: Uuid}`, strict (the web has no zod of its own: the schemas are built from those of the contracts)
const IdParams = environmentsCopy.params;
// Mirror of the API's local descriptors (method, path, params, body, response); drop when they move to @dozor/contracts.
const served = [
  defineEndpoint({ ...NONE, id: 'environments.update', method: 'PATCH', path: '/api/v1/environments/{id}', auth: USER, params: IdParams, body: CreateEnvironmentRequest.pick({ name: true, oncall_enabled: true }).partial(), response: Environment, summary: 'mirror' }),
  defineEndpoint({ ...NONE, id: 'environments.delete', method: 'DELETE', path: '/api/v1/environments/{id}', auth: USER, params: IdParams, response: NoContent, status: 204, summary: 'mirror' }),
  defineEndpoint({ ...NONE, id: 'environments.archived', method: 'GET', path: '/api/v1/environments/archived', auth: USER, response: list(Environment.extend({ archived_at: Timestamp, restorable_until: Timestamp }), LIMITS.environments * 10), summary: 'mirror' }),
  defineEndpoint({ ...NONE, id: 'environments.restore', method: 'POST', path: '/api/v1/environments/{id}/restore', auth: USER, params: IdParams, response: Environment, status: 200, summary: 'mirror' }),
];

const PROD = '00000000-0000-4000-8000-000000000001';
const STAGE = '00000000-0000-4000-8000-000000000002';
const SVC = '00000000-0000-4000-8000-000000000501';
const AT = '2026-11-01T10:00:00.000Z';
const env = (id: string, name: string, key: string) => ({ id, name, key, oncall_enabled: false, copied_from: null, created_at: AT });
const report = { rules: { requested: true, source_has_rules: false, source: null, copied: false }, not_copied: [] };

let server: ContractServer | null = null;
function open(answer: (call: WireCall) => WireReply) {
  server = contractServer([...endpoints, ...served], ErrorResponse, answer);
  return { source: createHttpEnvironmentsSource(server.api), calls: server.calls };
}
afterEach(() => {
  expect(server?.problems ?? []).toEqual([]);
  server = null;
});

const signal = () => new AbortController().signal;
const COPY = { name: 'stage-2', key: 'stage-2', rewrite: { from: '{service}.example.com', to: '{service}.stage.example.com' }, copy: { checks: true, rules: true, secrets: false, oncall: false } };

describe('S1 speaks the served environments API', () => {
  it('reads the list with its summaries and the archive with its restore window', async () => {
    const { source, calls } = open((call) =>
      call.endpoint === 'environments.list'
        ? { body: [{ ...env(PROD, 'production', 'production'), summary: { services: 3, checks: 7, open_incidents: 1 } }] }
        : { body: [{ ...env(STAGE, 'staging', 'staging'), archived_at: '2026-12-01T10:00:00.000Z', restorable_until: '2026-12-31T10:00:00.000Z' }] },
    );
    const [live] = await source.list(signal());
    expect(live).toMatchObject({ id: PROD, summary: { services: 3, checks: 7, openIncidents: 1 }, archivedAt: null });
    const [archived] = await source.listArchived(signal());
    expect(archived).toMatchObject({ id: STAGE, archivedAt: '2026-12-01T10:00:00.000Z', restorableUntil: '2026-12-31T10:00:00.000Z', summary: null });
    expect(calls.map((c) => c.endpoint)).toEqual(['environments.list', 'environments.archived']);
  });

  it('the archive comes in the order of creation; the screen gets the last archived first', async () => {
    const DEV = '00000000-0000-4000-8000-000000000003';
    const archived = (id: string, name: string, at: string) => ({ ...env(id, name, name), archived_at: at, restorable_until: '2026-12-31T10:00:00.000Z' });
    const { source } = open(() => ({ body: [archived(STAGE, 'staging', '2026-12-01T10:00:00.000Z'), archived(DEV, 'dev', '2026-12-05T10:00:00.000Z'), archived(PROD, 'old', '2026-12-01T10:00:00.000Z')] }));
    expect((await source.listArchived(signal())).map((r) => r.name)).toEqual(['dev', 'old', 'staging']);
  });

  it('create, rename, archive and restore go to their endpoints with the bodies of the contract', async () => {
    const { source, calls } = open((call) => {
      if (call.endpoint === 'environments.delete') return { status: 204 };
      if (call.endpoint === 'environments.create') return { body: env(STAGE, 'staging', 'staging') };
      return { body: env(STAGE, 'stage', 'staging') };
    });
    await source.create({ name: 'staging', key: 'staging' }, 'create-key-0001');
    await source.rename(STAGE, 'stage');
    await source.remove(STAGE);
    await source.restore(STAGE);
    expect(calls.map((c) => [c.endpoint, c.body, c.idempotencyKey])).toEqual([
      ['environments.create', { name: 'staging', key: 'staging' }, 'create-key-0001'],
      ['environments.update', { name: 'stage' }, null],
      ['environments.delete', undefined, null],
      ['environments.restore', undefined, expect.stringMatching(/^wire-key-/)],
    ]);
  });

  it('the copy preview is a dry run answering 200 with the preview; the copy answers 201 with the environment and its report', async () => {
    const { source, calls } = open((call) =>
      call.query['dry_run'] === 'true'
        ? { status: 200, body: { items: [{ service_id: SVC, service_name: 'gateway', from_url: 'https://gateway.example.com', to_url: 'https://gateway.stage.example.com', matched: true }], report } }
        : { body: { ...env(STAGE, 'stage-2', 'stage-2'), copied_from: PROD, report } },
    );
    const preview = await source.previewCopy(PROD, COPY);
    expect(preview.items[0]).toMatchObject({ matched: true, to_url: 'https://gateway.stage.example.com' });
    const created = await source.copy(PROD, COPY, 'copy-key-0001');
    expect(created).toMatchObject({ id: STAGE, copied_from: PROD });
    expect(calls.map((c) => [c.endpoint, c.params['id'], c.query])).toEqual([
      ['environments.copy', PROD, { dry_run: 'true' }],
      ['environments.copy', PROD, {}],
    ]);
  });

  it('the refusals of the API are read by their code and dotted field', async () => {
    const replies: WireReply[] = [
      { status: 409, error: { code: 'conflict', message: 'environment name: taken', field: 'body.name' } },
      { status: 409, error: { code: 'conflict', message: 'environment key: taken', field: 'body.key' } },
      { status: 409, error: { code: 'conflict', message: 'a member is limited to this environment only', field: 'env_scope' } },
      { status: 409, error: { code: 'invalid_state', message: 'the production environment cannot be deleted', field: 'key' } },
    ];
    const { source } = open(() => replies.shift() ?? { status: 500, error: { code: 'internal', message: 'x' } });
    expect(readServerProblem(await source.create({ name: 'staging', key: 'x' }, 'create-key-0002').catch((e: unknown) => e))).toEqual({ kind: 'conflict', field: 'name' });
    expect(readServerProblem(await source.create({ name: 'x', key: 'staging' }, 'create-key-0003').catch((e: unknown) => e))).toEqual({ kind: 'conflict', field: 'key' });
    expect(readInUse(await source.remove(STAGE).catch((e: unknown) => e))).toEqual({ agents: false, scopes: true });
    expect(readServerProblem(await source.remove(PROD).catch((e: unknown) => e))).toEqual({ kind: 'state' });
  });
});
