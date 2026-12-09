import { describe, expect, it } from 'vitest';
import { agentNotices, createHttpNoticeSource, secretNotices, type AgentSignal, type SecretSignal } from './notices';

const NOW = Date.parse('2026-12-03T12:00:00Z');
const MIN = 60_000;
const DAY = 86_400_000;
const agent = (name: string, over: Partial<AgentSignal> = {}): AgentSignal => ({ id: name, name, envIds: ['prod'], lastSeenAt: new Date(NOW - 14 * MIN).toISOString(), status: 'offline', ...over });
const secret = (name: string, inMs: number | null, usedBy = 1): SecretSignal => ({ id: name, name, caExpiresAt: inMs === null ? null : new Date(NOW + inMs).toISOString(), usedBy });

describe('agentNotices', () => {
  it('offline agents of the environment in view, longest outage first, capped, the rest counted', () => {
    const agents = [agent('a', { lastSeenAt: new Date(NOW - 5 * MIN).toISOString() }), agent('b', { lastSeenAt: new Date(NOW - 50 * MIN).toISOString() }), agent('c', { envIds: ['stage'] }), agent('d')];
    const out = agentNotices(agents, 'prod', NOW, 2);
    expect(out.shown).toEqual([{ kind: 'agent', name: 'b', minutes: 50, checks: null }, { kind: 'agent', name: 'd', minutes: 14, checks: null }]);
    expect(out.more).toBe(1);
    // every environment: the agent of staging counts too
    expect(agentNotices(agents, null, NOW, 10).shown).toHaveLength(4);
  });

  it('online, unknown status, never connected and an unreadable time are no outage', () => {
    const agents = [agent('on', { status: 'online' }), agent('odd', { status: 'unknown' }), agent('new', { lastSeenAt: null }), agent('bad', { lastSeenAt: 'yesterday' })];
    expect(agentNotices(agents, 'prod', NOW, 10)).toEqual({ shown: [], more: 0 });
  });

  it('a clock behind the agent is 0 minutes, never negative; a cap of 0 or below shows none and counts all', () => {
    const ahead = agent('x', { lastSeenAt: new Date(NOW + 5 * MIN).toISOString() });
    expect(agentNotices([ahead], 'prod', NOW, 3).shown[0]?.minutes).toBe(0);
    expect(agentNotices([ahead], 'prod', NOW, 0)).toEqual({ shown: [], more: 1 });
    expect(agentNotices([ahead], 'prod', NOW, -1)).toEqual({ shown: [], more: 1 });
    expect(agentNotices([ahead], 'prod', NOW, Number.NaN)).toEqual({ shown: [], more: 1 });
  });
});

describe('secretNotices', () => {
  it('within the window (the boundary included) or expired, soonest first; days are whole days, at least 1 while valid', () => {
    const out = secretNotices([secret('far', 30 * DAY + 1), secret('edge', 30 * DAY), secret('soon', 20.5 * DAY, 2), secret('hour', 3_600_000), secret('gone', -DAY, 0), secret('none', null)], NOW, 30);
    expect(out).toEqual([
      { kind: 'secret', name: 'gone', days: 0, checks: 0 },
      { kind: 'secret', name: 'hour', days: 1, checks: 1 },
      { kind: 'secret', name: 'soon', days: 20, checks: 2 },
      { kind: 'secret', name: 'edge', days: 30, checks: 1 },
    ]);
  });

  it('exactly now is expired; an unreadable date or a window that is not a number shows nothing', () => {
    expect(secretNotices([secret('now', 0)], NOW, 30)[0]?.days).toBe(0);
    expect(secretNotices([{ id: 'x', name: 'x', caExpiresAt: 'soon', usedBy: 1 }], NOW, 30)).toEqual([]);
    expect(secretNotices([secret('soon', DAY)], NOW, Number.NaN)).toEqual([]);
  });
});

describe('the HTTP source of the signals', () => {
  const ID = '00000000-0000-4000-8000-000000000001';
  it('reads GET /agents and GET /secrets of the contract; an answer that does not match is an error', async () => {
    const answers: Record<string, unknown> = {
      '/agents': [{ id: ID, name: 'dev-box', version: null, env_ids: [ID], last_seen_at: '2026-12-03T11:46:00Z', ip: null, status: 'offline' }],
      '/secrets': [{ id: ID, name: 'yc-root-ca', type: 'ca_cert', used_by: [ID, ID], value_env_ids: [null], ca_expires_at: '2026-12-23T12:00:00Z', updated_at: '2026-12-01T00:00:00Z' }, { id: ID, name: 'pw', type: 'password', used_by: [], value_env_ids: [null], updated_at: '2026-12-01T00:00:00Z' }],
    };
    const paths: string[] = [];
    // like the client: a parse error is a rejected request, not a throw of the call
    const api = { request: (o: { path: string; parse: (r: unknown) => unknown }) => { paths.push(o.path); return Promise.resolve().then(() => o.parse(answers[o.path])); } };
    const source = createHttpNoticeSource(api as never);
    const signal = new AbortController().signal;
    expect(await source.agents(signal)).toEqual([{ id: ID, name: 'dev-box', envIds: [ID], lastSeenAt: '2026-12-03T11:46:00Z', status: 'offline' }]);
    expect(await source.secrets(signal)).toEqual([{ id: ID, name: 'yc-root-ca', caExpiresAt: '2026-12-23T12:00:00Z', usedBy: 2 }, { id: ID, name: 'pw', caExpiresAt: null, usedBy: 0 }]);
    expect(paths).toEqual(['/agents', '/secrets']);
    answers['/agents'] = { items: [] };
    answers['/secrets'] = [{ id: ID }];
    await expect(source.agents(signal)).rejects.toThrow(TypeError);
    await expect(source.secrets(signal)).rejects.toThrow(TypeError);
  });
});
