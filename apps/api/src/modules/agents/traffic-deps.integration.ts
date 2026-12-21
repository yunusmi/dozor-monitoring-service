// Dependencies found by the agent (T-401) on the real database of a slot: the store derives unconfirmed `traffic` edges from the stored
// discovery list, under RLS of the agent's company, once per pair, never over an existing edge or a removed suggestion, bounded.
import 'reflect-metadata';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appDatabase, type Company, createCompany, createPerson, type Person } from '../../../test/support.ts';
import type { ApiDatabase } from '../../app/index.ts';
import type { Discovery } from './discoveries.ts';
import { INTERIM_AGENT_PARAMS } from './params.ts';
import { AgentStore } from './store.ts';
import { edgeKey, MAX_TRAFFIC_EDGES_PER_DISCOVERY, TRAFFIC_DEP_ACTION, TRAFFIC_DEP_OBJECT } from './traffic-deps.ts';

let db: ApiDatabase;
let owner: Person;
let a: Company;
let b: Company;
let store: AgentStore;

beforeAll(async () => {
  db = appDatabase();
  owner = await createPerson(db);
  a = await createCompany(db, owner);
  b = await createCompany(db, owner);
  store = new AgentStore(db, INTERIM_AGENT_PARAMS, null);
});

afterAll(async () => {
  await db.close();
});

type ServiceType = 'http' | 'postgres' | 'redis' | 'kafka' | 'server';

async function agentOf(company: Company): Promise<{ agentId: string; orgId: string }> {
  const agentId = await db.tenant(company.orgId, async ({ models, transaction, orgId }) => {
    const row = await models.Agent.create(
      { orgId, name: `t401-${randomUUID().slice(0, 8)}`, tokenHash: createHash('sha256').update(randomBytes(32)).digest(), envIds: [company.envId] },
      { transaction },
    );
    return row.id;
  });
  return { agentId, orgId: company.orgId };
}

/** A service with one address in the company's first environment (null: no address). */
async function service(company: Company, type: ServiceType, baseUrl: string | null): Promise<string> {
  return db.tenant(company.orgId, async ({ models, transaction, orgId }) => {
    const row = await models.Service.create({ orgId, name: `t401-${type}-${randomUUID().slice(0, 8)}`, type }, { transaction });
    await models.ServiceEnv.create({ orgId, serviceId: row.id, envId: company.envId, baseUrl, addressVia: 'agent' }, { transaction });
    return row.id;
  });
}

/** A check of the service that runs through these agents. */
async function checkThrough(company: Company, serviceId: string, agentIds: string[]): Promise<void> {
  await db.tenant(company.orgId, ({ models, transaction, orgId }) =>
    models.Check.create(
      { orgId, serviceId, kind: 'tcp', config: { host: 'x.internal', port: 1 }, runFrom: agentIds.map((id) => `agent:${id}`), intervalS: 30, timeoutMs: 5000 },
      { transaction },
    ),
  );
}

async function discover(agent: { agentId: string; orgId: string }, items: Discovery[]): Promise<void> {
  const at = (await store.connected(agent, null))?.lastSeenAt ?? 0;
  expect(['written', 'unchanged']).toContain(await store.writeDiscoveries(agent, items, at));
}

interface EdgeRow {
  readonly from: string;
  readonly to: string;
  readonly source: string;
  readonly confirmedAt: string | null;
}

async function edgesOf(company: Company): Promise<EdgeRow[]> {
  const rows = await db.tenant(company.orgId, ({ query }) =>
    query('SELECT service_id, depends_on_id, source, confirmed_at FROM service_deps WHERE org_id = $1 ORDER BY service_id, depends_on_id', [company.orgId]),
  );
  return rows.map((row) => ({
    from: String(row['service_id']),
    to: String(row['depends_on_id']),
    source: String(row['source']),
    confirmedAt: row['confirmed_at'] instanceof Date ? row['confirmed_at'].toISOString() : null,
  }));
}

async function suggestionsOf(company: Company): Promise<Readonly<Record<string, unknown>>[]> {
  return db.tenant(company.orgId, ({ query }) =>
    query('SELECT actor_type, actor_id, object_id, diff, source FROM audit_log WHERE org_id = $1 AND action = $2 AND object_type = $3 ORDER BY object_id', [
      company.orgId,
      TRAFFIC_DEP_ACTION,
      TRAFFIC_DEP_OBJECT,
    ]),
  );
}

const pg = (host: string, port = 5432): Discovery => ({ kind: 'postgres', host, port });
const http = (host: string, port: number): Discovery => ({ kind: 'http', host, port });
const sorted = <T extends { readonly from: string; readonly to: string }>(edges: readonly T[]): T[] => [...edges].sort((x, y) => edgeKey(x.from, x.to).localeCompare(edgeKey(y.from, y.to)));

describe('dependencies found by the agent (T-401)', () => {
  it('a discovered host:port of another service adds one unconfirmed traffic edge with its audit entry; again: nothing new', async () => {
    const agent = await agentOf(a);
    const api = await service(a, 'http', 'http://10.40.0.7:8080/health');
    const db1 = await service(a, 'postgres', '10.40.0.5');
    const cache = await service(a, 'redis', '10.40.0.6:6380');
    const web = await service(a, 'http', 'https://web.t401.example');
    const bare = await service(a, 'postgres', null);
    await checkThrough(a, api, [agent.agentId]);
    // its own address (api), a match by the standard port (db1), by an explicit port (cache); web and bare are not discovered
    await discover(agent, [pg('10.40.0.5'), http('10.40.0.7', 8080), { kind: 'redis', host: '10.40.0.6', port: 6380 }, pg('10.40.0.99')]);
    const before = await edgesOf(a);
    expect(await store.suggestTrafficDeps(agent)).toEqual({ written: 2, more: false });
    const added = (await edgesOf(a)).filter((e) => !before.some((o) => o.from === e.from && o.to === e.to));
    expect(sorted(added)).toEqual(
      sorted([
        { from: api, to: db1, source: 'traffic', confirmedAt: null },
        { from: api, to: cache, source: 'traffic', confirmedAt: null },
      ]),
    );
    expect(added.some((e) => e.to === api || e.to === web || e.to === bare)).toBe(false);
    const audit = (await suggestionsOf(a)).filter((row) => String(row['object_id']).startsWith(api));
    expect(audit.map((row) => row['object_id']).sort()).toEqual([edgeKey(api, cache), edgeKey(api, db1)].sort());
    expect(audit.every((row) => row['actor_type'] === 'system' && row['actor_id'] === null && row['source'] === 'system')).toBe(true);
    expect(audit.find((row) => row['object_id'] === edgeKey(api, db1))?.['diff']).toEqual({
      after: { service_id: api, depends_on_id: db1, source: 'traffic', confirmed: false, agent_id: agent.agentId },
    });

    // the same list again, and the next connection with the same list: idempotent
    expect(await store.suggestTrafficDeps(agent)).toEqual({ written: 0, more: false });
    await discover(agent, [pg('10.40.0.5'), http('10.40.0.7', 8080), { kind: 'redis', host: '10.40.0.6', port: 6380 }, pg('10.40.0.99')]);
    expect(await store.suggestTrafficDeps(agent)).toEqual({ written: 0, more: false });
    expect((await edgesOf(a)).length).toBe(before.length + 2);
    expect((await suggestionsOf(a)).filter((row) => String(row['object_id']).startsWith(api))).toHaveLength(2);
  });

  it('the services of the agent are the "from" end; a service checked by another agent or by none is not', async () => {
    const agent = await agentOf(a);
    const other = await agentOf(a);
    const mine = await service(a, 'http', 'http://10.41.0.1:8080');
    const theirs = await service(a, 'http', 'http://10.41.0.2:8080');
    const unchecked = await service(a, 'http', 'http://10.41.0.3:8080');
    const target = await service(a, 'postgres', '10.41.0.5:5432');
    await checkThrough(a, mine, [agent.agentId]);
    await checkThrough(a, theirs, [other.agentId]);
    await discover(agent, [pg('10.41.0.5')]);
    expect(await store.suggestTrafficDeps(agent)).toEqual({ written: 1, more: false });
    const edges = await edgesOf(a);
    expect(edges.filter((e) => e.to === target).map((e) => e.from)).toEqual([mine]);
    expect(edges.some((e) => e.from === theirs || e.from === unchecked)).toBe(false);
    // an agent that checks nothing suggests nothing, even at a matching address
    const idle = await agentOf(a);
    await discover(idle, [pg('10.41.0.5')]);
    expect(await store.suggestTrafficDeps(idle)).toEqual({ written: 0, more: false });
  });

  it('never across companies: the same address of a service of another company is no match, and its graph is untouched', async () => {
    const agent = await agentOf(a);
    const api = await service(a, 'http', 'http://10.42.0.1:8080');
    await checkThrough(a, api, [agent.agentId]);
    const foreign = await service(b, 'postgres', '10.42.0.5');
    const foreignApi = await service(b, 'http', 'http://10.42.0.1:8080');
    const beforeB = await edgesOf(b);
    await discover(agent, [pg('10.42.0.5'), http('10.42.0.1', 8080)]);
    expect(await store.suggestTrafficDeps(agent)).toEqual({ written: 0, more: false });
    expect((await edgesOf(a)).some((e) => e.from === api)).toBe(false);
    expect(await edgesOf(b)).toEqual(beforeB);
    // the agent of the other company with the same list: an edge in its own company only
    const agentB = await agentOf(b);
    await checkThrough(b, foreignApi, [agentB.agentId]);
    await discover(agentB, [pg('10.42.0.5'), http('10.42.0.1', 8080)]);
    expect(await store.suggestTrafficDeps(agentB)).toEqual({ written: 1, more: false });
    expect((await edgesOf(b)).filter((e) => e.from === foreignApi)).toEqual([{ from: foreignApi, to: foreign, source: 'traffic', confirmedAt: null }]);
    expect((await edgesOf(a)).some((e) => e.from === api)).toBe(false);
  });

  it('a manual edge, a confirmed traffic edge and an unconfirmed one are never overwritten; a removed suggestion never comes back', async () => {
    const agent = await agentOf(a);
    const api = await service(a, 'http', 'http://10.43.0.1:8080');
    const manual = await service(a, 'postgres', '10.43.0.2');
    const confirmed = await service(a, 'postgres', '10.43.0.3');
    const unconfirmed = await service(a, 'postgres', '10.43.0.4');
    const removed = await service(a, 'postgres', '10.43.0.5');
    await checkThrough(a, api, [agent.agentId]);
    const at = new Date('2026-12-20T10:00:00.000Z');
    await db.tenant(a.orgId, async ({ models, transaction, orgId }) => {
      await models.ServiceDep.create({ orgId, serviceId: api, dependsOnId: manual, source: 'manual', confirmedAt: at }, { transaction });
      await models.ServiceDep.create({ orgId, serviceId: api, dependsOnId: confirmed, source: 'traffic', confirmedAt: at }, { transaction });
      await models.ServiceDep.create({ orgId, serviceId: api, dependsOnId: unconfirmed, source: 'traffic', confirmedAt: null }, { transaction });
    });
    const list = [pg('10.43.0.2'), pg('10.43.0.3'), pg('10.43.0.4'), pg('10.43.0.5')];
    await discover(agent, list);
    expect(await store.suggestTrafficDeps(agent)).toEqual({ written: 1, more: false });
    const mine = (await edgesOf(a)).filter((e) => e.from === api);
    expect(sorted(mine)).toEqual(
      sorted([
        { from: api, to: manual, source: 'manual', confirmedAt: at.toISOString() },
        { from: api, to: confirmed, source: 'traffic', confirmedAt: at.toISOString() },
        { from: api, to: unconfirmed, source: 'traffic', confirmedAt: null },
        { from: api, to: removed, source: 'traffic', confirmedAt: null },
      ]),
    );
    // one memory entry per matched pair: the written edge, and "the edge existed" for the three that were there
    const memory = (await suggestionsOf(a)).filter((row) => String(row['object_id']).startsWith(api));
    expect(memory.map((row) => row['object_id']).sort()).toEqual([edgeKey(api, manual), edgeKey(api, confirmed), edgeKey(api, unconfirmed), edgeKey(api, removed)].sort());
    expect(memory.find((row) => row['object_id'] === edgeKey(api, manual))?.['diff']).toEqual({
      after: { service_id: api, depends_on_id: manual, edge_existed: true, agent_id: agent.agentId },
    });
    // a person removes (rejects) the suggestion: later lists never bring it back
    await db.tenant(a.orgId, ({ query }) => query('DELETE FROM service_deps WHERE org_id = $1 AND service_id = $2 AND depends_on_id = $3', [a.orgId, api, removed]));
    await discover(agent, list);
    expect(await store.suggestTrafficDeps(agent)).toEqual({ written: 0, more: false });
    expect((await edgesOf(a)).some((e) => e.from === api && e.to === removed)).toBe(false);
    // and no second memory entry for any pair
    expect((await suggestionsOf(a)).filter((row) => String(row['object_id']).startsWith(api))).toHaveLength(4);
  });

  it('a manual edge the agent matched and a person then removed never comes back as a suggestion (review r1)', async () => {
    const agent = await agentOf(a);
    const api = await service(a, 'http', 'http://10.47.0.1:8080');
    const target = await service(a, 'postgres', '10.47.0.5');
    await checkThrough(a, api, [agent.agentId]);
    await db.tenant(a.orgId, ({ models, transaction, orgId }) =>
      models.ServiceDep.create({ orgId, serviceId: api, dependsOnId: target, source: 'manual', confirmedAt: new Date() }, { transaction }),
    );
    await discover(agent, [pg('10.47.0.5')]);
    expect(await store.suggestTrafficDeps(agent)).toEqual({ written: 0, more: false });
    expect((await suggestionsOf(a)).map((row) => row['object_id'])).toContain(edgeKey(api, target));
    await db.tenant(a.orgId, ({ query }) => query('DELETE FROM service_deps WHERE org_id = $1 AND service_id = $2 AND depends_on_id = $3', [a.orgId, api, target]));
    await discover(agent, [pg('10.47.0.5')]);
    expect(await store.suggestTrafficDeps(agent)).toEqual({ written: 0, more: false });
    expect((await edgesOf(a)).some((e) => e.from === api)).toBe(false);
  });

  it('a pair whose reverse edge counts (manual or confirmed) is skipped; an unconfirmed reverse edge does not stop it (review r1)', async () => {
    const agent = await agentOf(a);
    const api = await service(a, 'http', 'http://10.48.0.1:8080');
    const worker = await service(a, 'http', 'http://10.48.0.2:8080');
    const db1 = await service(a, 'postgres', '10.48.0.5');
    const cache = await service(a, 'redis', '10.48.0.6');
    const queue = await service(a, 'kafka', '10.48.0.7');
    await checkThrough(a, api, [agent.agentId]);
    await db.tenant(a.orgId, async ({ models, transaction, orgId }) => {
      // db1 -> api confirmed traffic, worker -> api manual, cache -> api unconfirmed traffic
      await models.ServiceDep.create({ orgId, serviceId: db1, dependsOnId: api, source: 'traffic', confirmedAt: new Date() }, { transaction });
      await models.ServiceDep.create({ orgId, serviceId: worker, dependsOnId: api, source: 'manual', confirmedAt: new Date() }, { transaction });
      await models.ServiceDep.create({ orgId, serviceId: cache, dependsOnId: api, source: 'traffic', confirmedAt: null }, { transaction });
    });
    await discover(agent, [pg('10.48.0.5'), http('10.48.0.2', 8080), { kind: 'redis', host: '10.48.0.6', port: 6379 }, { kind: 'kafka', host: '10.48.0.7', port: 9092 }]);
    expect(await store.suggestTrafficDeps(agent)).toEqual({ written: 2, more: false });
    expect(sorted((await edgesOf(a)).filter((e) => e.from === api))).toEqual(
      sorted([
        { from: api, to: cache, source: 'traffic', confirmedAt: null },
        { from: api, to: queue, source: 'traffic', confirmedAt: null },
      ]),
    );
    // the skipped pairs get no memory: once the reverse edge is gone, they may be suggested
    expect((await suggestionsOf(a)).map((row) => row['object_id'])).not.toContain(edgeKey(api, db1));
    await db.tenant(a.orgId, ({ query }) => query('DELETE FROM service_deps WHERE org_id = $1 AND service_id = $2 AND depends_on_id = $3', [a.orgId, db1, api]));
    expect(await store.suggestTrafficDeps(agent)).toEqual({ written: 1, more: false });
    expect((await edgesOf(a)).some((e) => e.from === api && e.to === db1)).toBe(true);
  });

  it(`at most ${MAX_TRAFFIC_EDGES_PER_DISCOVERY} edges per list; the rest with the next ones, each once`, async () => {
    const agent = await agentOf(a);
    const api = await service(a, 'http', 'http://10.44.0.1:8080');
    await checkThrough(a, api, [agent.agentId]);
    const targets: string[] = [];
    const list: Discovery[] = [];
    for (let i = 0; i < MAX_TRAFFIC_EDGES_PER_DISCOVERY + 5; i += 1) {
      const host = `10.44.${String(1 + Math.floor(i / 200))}.${String(10 + (i % 200))}`;
      targets.push(await service(a, 'postgres', host));
      list.push(pg(host));
    }
    await discover(agent, list);
    expect(await store.suggestTrafficDeps(agent)).toEqual({ written: MAX_TRAFFIC_EDGES_PER_DISCOVERY, more: true });
    expect((await edgesOf(a)).filter((e) => e.from === api)).toHaveLength(MAX_TRAFFIC_EDGES_PER_DISCOVERY);
    expect(await store.suggestTrafficDeps(agent)).toEqual({ written: 5, more: false });
    expect(await store.suggestTrafficDeps(agent)).toEqual({ written: 0, more: false });
    const mine = (await edgesOf(a)).filter((e) => e.from === api);
    expect(mine.map((e) => e.to).sort()).toEqual([...targets].sort());
    expect((await suggestionsOf(a)).filter((row) => String(row['object_id']).startsWith(api))).toHaveLength(targets.length);
  });

  it('two processes suggesting at once for one company: each pair once, one audit entry per edge', async () => {
    const agent = await agentOf(a);
    const second = await agentOf(a);
    const api = await service(a, 'http', 'http://10.45.0.1:8080');
    const t1 = await service(a, 'postgres', '10.45.0.5');
    const t2 = await service(a, 'postgres', '10.45.0.6');
    await checkThrough(a, api, [agent.agentId, second.agentId]);
    await discover(agent, [pg('10.45.0.5'), pg('10.45.0.6')]);
    await discover(second, [pg('10.45.0.5'), pg('10.45.0.6')]);
    const outcomes = await Promise.all([store.suggestTrafficDeps(agent), store.suggestTrafficDeps(second), store.suggestTrafficDeps(agent)]);
    expect(outcomes.reduce((sum, o) => sum + o.written, 0)).toBe(2);
    expect(sorted((await edgesOf(a)).filter((e) => e.from === api))).toEqual(
      sorted([
        { from: api, to: t1, source: 'traffic', confirmedAt: null },
        { from: api, to: t2, source: 'traffic', confirmedAt: null },
      ]),
    );
    expect((await suggestionsOf(a)).filter((row) => String(row['object_id']).startsWith(api))).toHaveLength(2);
  });

  it('an agent that was removed, or of no list yet, suggests nothing', async () => {
    const agent = await agentOf(a);
    const api = await service(a, 'http', 'http://10.46.0.1:8080');
    await service(a, 'postgres', '10.46.0.5');
    await checkThrough(a, api, [agent.agentId]);
    expect(await store.suggestTrafficDeps(agent)).toEqual({ written: 0, more: false });
    expect(await store.suggestTrafficDeps({ agentId: randomUUID(), orgId: a.orgId })).toEqual({ written: 0, more: false });
  });
});
