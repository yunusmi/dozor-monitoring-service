import { CreateDeployRequest, Deploy } from '@dozor/contracts/deploys';
import { describe, expect, it } from 'vitest';
import type { Api } from '../slo/shared';
import { createHttpServiceOpsSource } from './source';

const UUID = (n: number): string => `8f4b6e2e-2f0a-4b8e-9c1a-${String(n).padStart(12, '0')}`;
const DEPLOY = { id: UUID(1), env_id: UUID(2), service_id: UUID(3), version: '1.4.3', deployed_by: 'Аня', source: 'manual', at: '2026-12-03T12:00:00Z' };

function fakeApi(answer: unknown) {
  const calls: { method?: string | undefined; path: string; body?: unknown; query?: Record<string, unknown> | undefined }[] = [];
  const request = (o: { method?: string; path: string; body?: unknown; query?: Record<string, unknown>; parse: (raw: unknown) => unknown }) => {
    calls.push({ method: o.method, path: o.path, body: o.body, query: o.query });
    try { return Promise.resolve(o.parse(answer)); } catch (error) { return Promise.reject(error instanceof Error ? error : new Error('parse')); }
  };
  return { api: { request } as unknown as Api, calls };
}

describe('the HTTP source of K5 against the contract', () => {
  it('marking a deploy sends a CreateDeployRequest and parses a Deploy', async () => {
    const { api, calls } = fakeApi(DEPLOY);
    const row = await createHttpServiceOpsSource(api).mark({ serviceId: UUID(3), envId: UUID(2), version: '1.4.3', deployedBy: 'Аня' }, 'key-123456789');
    expect(Deploy.safeParse(DEPLOY).success).toBe(true);
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/deploys' });
    expect(CreateDeployRequest.safeParse(calls[0]?.body).success).toBe(true);
    expect(row.version).toBe('1.4.3');
  });

  it('a person marks without deployed_by: the body is still a CreateDeployRequest', async () => {
    const { api, calls } = fakeApi(DEPLOY);
    await createHttpServiceOpsSource(api).mark({ serviceId: UUID(3), envId: UUID(2), version: '1.4.3' }, 'key-123456789');
    expect(calls[0]?.body).toEqual({ service: UUID(3), env: UUID(2), version: '1.4.3' });
    expect(CreateDeployRequest.safeParse(calls[0]?.body).success).toBe(true);
  });

  it('an unreadable answer is an error', async () => {
    await expect(createHttpServiceOpsSource(fakeApi({ nope: 1 }).api).mark({ serviceId: UUID(3), envId: UUID(2), version: 'v', deployedBy: 'a' }, 'key-123456789')).rejects.toThrow();
  });

  it('the list of deploys is a page of Deploy rows asked for one environment; rows that do not read are dropped', async () => {
    const { api, calls } = fakeApi({ items: [DEPLOY, { id: 'x' }], next_cursor: null });
    const rows = await createHttpServiceOpsSource(api).deploys(UUID(3), UUID(2), new AbortController().signal);
    expect(rows).toHaveLength(1);
    expect(calls[0]?.path).toBe(`/services/${UUID(3)}/deploys`);
    expect(calls[0]?.query?.['env']).toBe(UUID(2));
  });

  it('the metrics ask for the environment and the range', async () => {
    const { api, calls } = fakeApi({ source: null, points: [], routes: [], summary: {} });
    await createHttpServiceOpsSource(api).metrics(UUID(3), UUID(2), '7d', new AbortController().signal);
    expect(calls[0]?.query).toEqual({ env: UUID(2), range: '7d' });
  });
});
