import { describe, expect, it } from 'vitest';
import { DiscoveredItem } from '../agent-protocol/index.ts';
import { AgentDiscoveries, AgentDiscovery, agentsDiscoveries, MAX_AGENT_DISCOVERIES } from './index.ts';

const agentId = '01900000-0000-7000-8000-000000000003';
const item = { kind: 'postgres', host: '10.0.0.5', port: 5432 };

describe('GET /agents/{id}/discoveries (T-252)', () => {
  it('is a viewer-level read of the company, without audit or Idempotency-Key', () => {
    expect(agentsDiscoveries).toMatchObject({ method: 'GET', path: '/api/v1/agents/{id}/discoveries', minRole: 'viewer', action: 'view' });
    expect(agentsDiscoveries.audited).toBe(false);
    expect(agentsDiscoveries.idempotent).toBe(false);
    expect(agentsDiscoveries.params.safeParse({ id: 'nope' }).success).toBe(false);
  });

  it('answers the time of the list (null: nothing reported yet) and at most 1000 items', () => {
    expect(AgentDiscoveries.safeParse({ agent_id: agentId, discovered_at: null, items: [] }).success).toBe(true);
    expect(AgentDiscoveries.safeParse({ agent_id: agentId, discovered_at: '2026-12-10T10:00:00.000Z', items: [item] }).success).toBe(true);
    expect(MAX_AGENT_DISCOVERIES).toBe(1000);
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ ...item, port: (i % 65535) + 1 }));
    expect(AgentDiscoveries.safeParse({ agent_id: agentId, discovered_at: null, items: many(1000) }).success).toBe(true);
    expect(AgentDiscoveries.safeParse({ agent_id: agentId, discovered_at: null, items: many(1001) }).success).toBe(false);
    expect(AgentDiscoveries.safeParse({ agent_id: agentId, items: [] }).success).toBe(false);
  });

  it('an item is the protocol item: the same kinds, host 1 to 253, port 1 to 65535', () => {
    for (const candidate of [
      item,
      { ...item, port: 1 },
      { ...item, port: 65535 },
      { ...item, host: 'h'.repeat(253) },
      { ...item, port: 0 },
      { ...item, port: 65536 },
      { ...item, port: 80.5 },
      { ...item, host: '' },
      { ...item, host: 'h'.repeat(254) },
      { ...item, kind: 'mysql' },
    ]) {
      expect(AgentDiscovery.safeParse(candidate).success, JSON.stringify(candidate).slice(0, 60)).toBe(DiscoveredItem.safeParse(candidate).success);
    }
    expect(AgentDiscovery.safeParse({ ...item, port: 0 }).success).toBe(false);
  });
});
