import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { findDeployLink, INTERIM_DEPLOY_LINK_WINDOW_MS } from '@dozor/core/incidents';
import { describe, expect, it } from 'vitest';
import { candidatesStatement, fenceCte, MAX_CANDIDATE_DEPLOYS, toCandidates } from './deploy-link.ts';
import { INTERIM_ENGINE_PARAMS } from './params.ts';
import { IncidentStore } from './store.ts';

const ORG = '0190a1b2-c3d4-7e5f-8a9b-0000000000f1';
const ENV = '0190a1b2-c3d4-7e5f-8a9b-0000000000e1';
const SERVICE = '0190a1b2-c3d4-7e5f-8a9b-0000000000a1';
const DEP = '0190a1b2-c3d4-7e5f-8a9b-0000000000a2';
const CHECK = '0190a1b2-c3d4-7e5f-8a9b-0000000000c1';
const START = Date.UTC(2026, 11, 21, 12, 0, 0);
const MIN = 60_000;

describe('the window: one value for the engine and the deploy API (Q-23 open)', () => {
  it('the engine links with the interim 30 minutes of core', () => {
    expect(INTERIM_ENGINE_PARAMS.deployLinkWindowMs).toBe(INTERIM_DEPLOY_LINK_WINDOW_MS);
    expect(INTERIM_DEPLOY_LINK_WINDOW_MS).toBe(30 * MIN);
  });

  it("the API's DEPLOY_LINK_WINDOW_MS (deploys/link.ts, the backward link) is the same number", () => {
    const source = readFileSync(join(import.meta.dirname, '..', '..', '..', 'api', 'src', 'modules', 'deploys', 'link.ts'), 'utf8');
    const found = /export const DEPLOY_LINK_WINDOW_MS = ([0-9_ *]+);/.exec(source)?.[1];
    expect(found).toBeDefined();
    const value = (found ?? '').split('*').reduce((product, factor) => product * Number(factor.trim().replaceAll('_', '')), 1);
    expect(value).toBe(INTERIM_ENGINE_PARAMS.deployLinkWindowMs);
    // and the same number of candidate deploys per incident
    expect(/export const MAX_CANDIDATE_DEPLOYS = 200;/.test(source)).toBe(true);
    expect(MAX_CANDIDATE_DEPLOYS).toBe(200);
  });
});

describe('candidatesStatement: the related services and the deploys of the window, as the API reads them', () => {
  it('bounds from the START of the incident: start - window <= at <= start, the environment, the company, newest first, bounded', () => {
    const { sql, values } = candidatesStatement(ORG, ENV, SERVICE, START, 30 * MIN);
    expect(values).toEqual([ORG, SERVICE, ENV, new Date(START - 30 * MIN), new Date(START), MAX_CANDIDATE_DEPLOYS]);
    expect(sql).toContain('d.org_id = $1 AND d.env_id = $3 AND d.service_id IN (SELECT service_id FROM rel) AND d.at >= $4 AND d.at <= $5');
    expect(sql).toContain('ORDER BY d.at DESC, d.id DESC LIMIT $6');
    // the service and what it depends on, one level, suggested ones too (no confirmed_at filter), of this company
    expect(sql).toContain('SELECT $2::uuid AS service_id UNION SELECT dep.depends_on_id FROM service_deps dep WHERE dep.org_id = $1 AND dep.service_id = $2::uuid');
    expect(sql).not.toContain('confirmed_at');
  });

  it('toCandidates: related ids and deploys as core reads them; a broken row is skipped, a broken instant is NaN', () => {
    const at = new Date(START - 5 * MIN);
    const read = toCandidates([
      { part: 'r', service_id: SERVICE },
      { part: 'r', service_id: DEP },
      { part: 'r', service_id: null },
      { part: 'd', service_id: DEP, id: 'd1', env_id: ENV, version: '1.2', at },
      { part: 'd', service_id: DEP, id: 'd2', env_id: ENV, version: '1.3', at: 'not a date' },
      { part: 'd', service_id: DEP, id: null, env_id: ENV, version: '1.4', at },
      { part: 'x', service_id: DEP, id: 'd5', env_id: ENV, version: '1.5', at },
    ]);
    expect([...read.related]).toEqual([SERVICE, DEP]);
    expect(read.deploys).toEqual([
      { id: 'd1', envId: ENV, serviceId: DEP, version: '1.2', at: at.getTime() },
      { id: 'd2', envId: ENV, serviceId: DEP, version: '1.3', at: Number.NaN },
    ]);
    // core skips the broken one and links the other
    const link = findDeployLink({ incident: { envId: ENV, startedAt: START }, relatedServiceIds: read.related, deploys: read.deploys, windowMs: 30 * MIN });
    expect(link.status === 'linked' && link.link.deployId).toBe('d1');
  });
});

describe('the fence: the service_envs rows of the related services, after the company row', () => {
  it('fenceCte locks FOR NO KEY UPDATE (conflicts with the FOR SHARE of the deploy API), in id order, only after the company row', () => {
    const cte = fenceCte('$3', '$7', 'org');
    expect(cte).toMatch(/^fence AS MATERIALIZED \(SELECT 1 AS found FROM service_envs se/);
    expect(cte).toContain('se.org_id = $1 AND se.env_id = $3::uuid AND EXISTS (SELECT 1 FROM org)');
    expect(cte).toContain('se.service_id IN (SELECT $7::uuid AS service_id UNION SELECT dep.depends_on_id FROM service_deps dep');
    expect(cte).toMatch(/ORDER BY se\.service_id FOR NO KEY UPDATE OF se\)$/);
  });

  const fake = () => {
    const calls: { sql: string; values: readonly unknown[] }[] = [];
    const query = (sql: string, values: readonly unknown[] = []) => {
      calls.push({ sql, values });
      return Promise.resolve([{ moved: true, stored: true, locked: true, fenced: '1' }]);
    };
    return { query, calls };
  };

  it('decide of an opening with a fence: company row CTE, the fence after it, both referenced; the root service is the last value', async () => {
    for (const expect_ of [null, START - MIN]) {
      const f = fake();
      await new IncidentStore(f.query, ORG, () => 'id').decide(CHECK, ENV, expect_, START, 'fail', true, { rootServiceId: SERVICE });
      const call = f.calls[0];
      const root = `$${String(call?.values.length)}`;
      expect(call?.values.at(-1)).toBe(SERVICE);
      expect(call?.values).toHaveLength(expect_ === null ? 6 : 7);
      expect(call?.sql).toContain('org AS MATERIALIZED (SELECT 1 AS found FROM orgs WHERE id = $1 FOR NO KEY UPDATE)');
      expect(call?.sql).toContain(fenceCte('$3', root, 'org'));
      expect(call?.sql).toContain('EXISTS (SELECT 1 FROM org) AS locked, (SELECT count(*) FROM fence) AS fenced');
      // the company row is locked once, in its CTE
      expect(call?.sql.match(/FROM orgs/g)).toHaveLength(1);
    }
  });

  it('decide without a fence is the statement of before: no service_envs lock, no extra value', async () => {
    const locked = fake();
    await new IncidentStore(locked.query, ORG, () => 'id').decide(CHECK, ENV, null, START, 'fail', true, null);
    expect(locked.calls[0]?.sql).toContain('EXISTS (SELECT 1 FROM orgs WHERE id = $1 FOR NO KEY UPDATE) AS locked');
    expect(locked.calls[0]?.sql).not.toContain('service_envs');
    expect(locked.calls[0]?.values).toHaveLength(5);
    // a fence without the company row is never taken: the lock order is the company row first
    const plain = fake();
    await new IncidentStore(plain.query, ORG, () => 'id').decide(CHECK, ENV, null, START, 'fail', false, { rootServiceId: SERVICE });
    expect(plain.calls[0]?.sql).not.toMatch(/service_envs|orgs/);
    expect(plain.calls[0]?.values).toHaveLength(5);
  });

  it('deployCandidates runs candidatesStatement and reads its rows', async () => {
    const calls: { sql: string; values: readonly unknown[] }[] = [];
    const query = (sql: string, values: readonly unknown[] = []) => {
      calls.push({ sql, values });
      return Promise.resolve([
        { part: 'r', service_id: SERVICE },
        { part: 'd', service_id: SERVICE, id: 'd1', env_id: ENV, version: '9', at: new Date(START) },
      ]);
    };
    const read = await new IncidentStore(query, ORG, () => 'id').deployCandidates(ENV, SERVICE, START, 30 * MIN);
    expect(calls).toEqual([candidatesStatement(ORG, ENV, SERVICE, START, 30 * MIN)]);
    expect(read).toEqual({ related: new Set([SERVICE]), deploys: [{ id: 'd1', envId: ENV, serviceId: SERVICE, version: '9', at: START }] });
  });
});
