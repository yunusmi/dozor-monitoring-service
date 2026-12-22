// T-167: T3 through the real client against the contract (features/services/wire.test-utils.ts).
import { endpoints as agentEndpoints } from '@dozor/contracts/agents';
import { endpoints as checkEndpoints } from '@dozor/contracts/checks';
import { ErrorResponse } from '@dozor/contracts/common';
import { endpoints as environmentEndpoints } from '@dozor/contracts/environments';
import { afterEach, describe, expect, it } from 'vitest';
import { contractServer, type ContractServer, type WireCall, type WireReply } from '../services/wire.test-utils';
import { createHttpAgentsSource } from './source';

const PROD = '00000000-0000-4000-8000-0000000000e1';
const AGENT = '00000000-0000-4000-8000-000000000b01';
const CHECK = '00000000-0000-4000-8000-000000000c01';
const SVC = '00000000-0000-4000-8000-000000000a01';
const AT = '2026-11-01T10:00:00.000Z';
const agent = { id: AGENT, name: 'acme-dc-1', version: null, env_ids: [PROD], last_seen_at: null, ip: null, status: 'offline' };

let server: ContractServer | null = null;
function open(answer: (call: WireCall) => WireReply) {
  server = contractServer([...agentEndpoints, ...environmentEndpoints, ...checkEndpoints], ErrorResponse, answer);
  return { source: createHttpAgentsSource(server.api), calls: server.calls };
}
afterEach(() => {
  expect(server?.problems ?? []).toEqual([]);
  server = null;
});
const signal = () => new AbortController().signal;

describe('T3 speaks the contract', () => {
  it('reads the agents, the environments to pick and the checks that run nowhere', async () => {
    const { source, calls } = open((call) => {
      if (call.endpoint === 'agents.list') return { body: [agent] };
      if (call.endpoint === 'environments.list') return { body: [{ id: PROD, name: 'production', key: 'production', oncall_enabled: true, copied_from: null, created_at: AT, summary: { services: 1, checks: 2, open_incidents: 0 } }] };
      return { body: { items: [{ id: CHECK, kind: 'postgres', name: 'db.example.com:5432', service_id: SVC, service_name: 'billing', reason: 'agent_offline' }], truncated: calls.length > 3 } };
    });
    expect((await source.listAgents(signal()))[0]).toMatchObject({ id: AGENT, status: 'offline' });
    expect(await source.listEnvironments(signal())).toEqual([{ id: PROD, name: 'production', key: 'production' }]);
    expect(await source.listNotRunning(signal())).toEqual({ items: [{ id: CHECK, name: 'db.example.com:5432', serviceName: 'billing', reason: 'agent_offline' }], truncated: false });
    // more than MAX_NOT_RUNNING: the flag of the contract reaches the screen
    expect((await source.listNotRunning(signal())).truncated).toBe(true);
    expect(calls.map((c) => c.endpoint)).toEqual(['agents.list', 'environments.list', 'checks.notRunning', 'checks.notRunning']);
  });

  it('registers with the key of the action and keeps the token only in the answer; removes with DELETE', async () => {
    const { source, calls } = open((call) =>
      call.endpoint === 'agents.create'
        ? { body: { agent, token: 'dz_agent_secret', install: { docker: 'docker run ...', helm: 'helm install ...', binary: './dozor-agent' } } }
        : { status: 204 },
    );
    const issued = await source.createAgent({ name: 'acme-dc-1', envIds: [PROD], discovery: null }, 'agent-key-0001');
    expect(issued).toMatchObject({ agent: { id: AGENT }, token: 'dz_agent_secret' });
    await source.deleteAgent(AGENT);
    expect(calls.map((c) => [c.endpoint, c.body, c.idempotencyKey])).toEqual([
      ['agents.create', { name: 'acme-dc-1', env_ids: [PROD] }, 'agent-key-0001'],
      ['agents.delete', undefined, null],
    ]);
  });

  it('T-414: the consent to discovery goes with its networks, as O4 sends it; no consent sends no discovery', async () => {
    const { source, calls } = open(() => ({ body: { agent, token: 'dz_agent_secret', install: { docker: 'docker run ...', helm: 'helm install ...', binary: './dozor-agent' } } }));
    await source.createAgent({ name: 'acme-dc-1', envIds: [PROD], discovery: { cidrs: ['10.0.4.0/24', '172.16.0.0/24'] } }, 'agent-key-0002');
    await source.createAgent({ name: 'acme-dc-2', envIds: [PROD], discovery: null }, 'agent-key-0003');
    expect(calls.map((c) => c.body)).toEqual([
      { name: 'acme-dc-1', env_ids: [PROD], discovery: { cidrs: ['10.0.4.0/24', '172.16.0.0/24'] } },
      { name: 'acme-dc-2', env_ids: [PROD] },
    ]);
    expect(calls[1]?.body).not.toHaveProperty('discovery');
  });
});
