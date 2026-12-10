// Database tests of agent_discoveries (T-252, migration 0003-96): the bound of 1000 rows per agent (also for two writers at once), the
// constraints of a row and of the discovery times on agents, the cascade with the agent, and what dozor_app may do. Catalog, isolation
// and model tests cover the table through area.ts.
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type App, appDatabase, asContext, type Company, connect, createCompany, stateOf } from '../../client/integration/support.ts';
import { MAX_AGENT_DISCOVERIES } from './discoveries.ts';

let db: App;
let a: Company;
let b: Company;
let app: pg.Client;
let second: pg.Client;

beforeAll(async () => {
  db = appDatabase();
  a = await createCompany(db);
  b = await createCompany(db);
  app = await connect('dozor_app');
  second = await connect('dozor_app');
  // createCompany adds the rows of the area fixture (one discovered service): these tests start from an agent without a list.
  for (const company of [a, b]) {
    await db.tenant(company.orgId, async ({ query }) => {
      await query('DELETE FROM agent_discoveries WHERE agent_id = $1', [company.agentId]);
      await query('UPDATE agents SET discovered_at = NULL, discovery_connected_at = NULL WHERE id = $1', [company.agentId]);
    });
  }
});
afterAll(async () => {
  await app.end();
  await second.end();
  await db.close();
});

const inOrg = <T>(client: pg.Client, orgId: string, fn: () => Promise<T>): Promise<T> => asContext(client, { 'app.org_id': orgId }, fn);
/** `count` rows for the agent, hosts 10.<from / 256>.<from % 256> and on, one statement. */
const FILL = `INSERT INTO agent_discoveries (org_id, agent_id, kind, host, port, seen_at)
  SELECT $1, $2, 'http', '10.' || (i / 256) || '.' || (i % 256) || '.1', 80, now() FROM generate_series($3::int, $3::int + $4::int - 1) AS i`;
const fill = (client: pg.Client, company: Company, from: number, count: number): Promise<unknown> =>
  client.query(FILL, [company.orgId, company.agentId, from, count]);
const one = (client: pg.Client, company: Company, kind: string, host: string, port: number): Promise<unknown> =>
  client.query('INSERT INTO agent_discoveries (org_id, agent_id, kind, host, port, seen_at) VALUES ($1, $2, $3, $4, $5, now())', [
    company.orgId,
    company.agentId,
    kind,
    host,
    port,
  ]);
const countOf = async (client: pg.Client, company: Company): Promise<number> =>
  Number((await client.query<{ n: string }>('SELECT count(*) AS n FROM agent_discoveries WHERE agent_id = $1', [company.agentId])).rows[0]?.n);

describe('the bound of 1000 per agent', () => {
  it('exactly 1000 pass in one statement, 1001 are refused with check_violation agent_discoveries_bound', async () => {
    expect(MAX_AGENT_DISCOVERIES).toBe(1000);
    await inOrg(app, a.orgId, async () => {
      expect(await stateOf(() => fill(app, a, 0, 1000))).toBeNull();
      expect(await countOf(app, a)).toBe(1000);
    });
    await inOrg(app, a.orgId, async () => {
      const error = await fill(app, a, 0, 1001).then(
        () => null,
        (e: unknown) => e,
      );
      expect(error).toMatchObject({ code: '23514', constraint: 'agent_discoveries_bound', table: 'agent_discoveries' });
    });
  });

  it('counts the rows already there: 1000 and one more in a second statement is refused', async () => {
    await inOrg(app, a.orgId, async () => {
      await fill(app, a, 0, 1000);
      expect(await stateOf(() => one(app, a, 'redis', '10.200.0.1', 6379))).toBe('23514');
    });
  });

  it('the bound is per agent: another company\'s agent has its own 1000', async () => {
    await inOrg(app, a.orgId, async () => {
      await fill(app, a, 0, 1000);
    });
    await inOrg(app, b.orgId, async () => {
      expect(await stateOf(() => fill(app, b, 0, 1000))).toBeNull();
    });
  });

  it('two writers of one agent at once: the second waits for the agent row and counts the rows of the first', async () => {
    await app.query('BEGIN');
    await app.query("SELECT set_config('app.org_id', $1, true)", [a.orgId]);
    await second.query('BEGIN');
    await second.query("SELECT set_config('app.org_id', $1, true)", [a.orgId]);
    let committed = false;
    try {
      await fill(app, a, 0, 600);
      // Different hosts, so no unique key makes the second wait: only the lock of the trigger does.
      const late = fill(second, a, 600, 600).then(
        () => null,
        (e: unknown) => e,
      );
      await app.query('COMMIT');
      committed = true;
      expect(await late).toMatchObject({ code: '23514', constraint: 'agent_discoveries_bound' });
    } finally {
      if (!committed) await app.query('ROLLBACK');
      await second.query('ROLLBACK');
      await db.tenant(a.orgId, ({ query }) => query('DELETE FROM agent_discoveries WHERE agent_id = $1', [a.agentId]));
    }
    expect(await db.tenant(a.orgId, ({ query }) => query('SELECT 1 FROM agent_discoveries WHERE agent_id = $1', [a.agentId]))).toEqual([]);
  });
});

describe('a row', () => {
  it('takes a kind of the protocol, a lower-case host of 1 to 253 characters and a port of 1 to 65535', async () => {
    const tries: [string, string, number, string | null][] = [
      ['postgres', '10.0.0.5', 5432, null],
      ['k8s', 'node-1.cluster.local', 1, null],
      ['kafka', 'fe80::1%eth0', 65535, null],
      ['http', 'a'.repeat(253), 80, null],
      ['http', 'a'.repeat(254), 80, '23514'],
      ['http', '', 80, '23514'],
      ['http', 'DB.local', 80, '23514'],
      ['http', 'db local', 80, '23514'],
      ['http', 'db\nlocal', 80, '23514'],
      ['mysql', 'db', 3306, '23514'],
      ['http', 'db', 0, '23514'],
      ['http', 'db', 65536, '23514'],
    ];
    for (const [kind, host, port, expected] of tries) {
      const state = await inOrg(app, a.orgId, () => stateOf(() => one(app, a, kind, host, port)));
      expect([kind, host.slice(0, 20), port, state]).toEqual([kind, host.slice(0, 20), port, expected]);
    }
  });

  it('is one per (agent, kind, host, port)', async () => {
    await inOrg(app, a.orgId, async () => {
      await one(app, a, 'redis', '10.0.0.7', 6379);
      expect(await stateOf(() => one(app, a, 'server', '10.0.0.7', 6379))).toBeNull();
      expect(await stateOf(() => one(app, a, 'redis', '10.0.0.7', 6380))).toBeNull();
      expect(await stateOf(() => one(app, a, 'redis', '10.0.0.7', 6379))).toBe('23505');
    });
  });

  it('names an agent of its own company: another company\'s agent is a foreign key violation, its rows are not seen', async () => {
    await inOrg(app, b.orgId, async () => {
      const state = await stateOf(() =>
        app.query("INSERT INTO agent_discoveries (org_id, agent_id, kind, host, port, seen_at) VALUES ($1, $2, 'http', 'x', 80, now())", [
          b.orgId,
          a.agentId,
        ]),
      );
      expect(state).toBe('23503');
    });
    await db.tenant(a.orgId, ({ query }) => query("INSERT INTO agent_discoveries (org_id, agent_id, kind, host, port, seen_at) VALUES ($1, $2, 'http', 'seen-by-a', 80, now())", [a.orgId, a.agentId]));
    try {
      expect(await inOrg(app, b.orgId, () => countOf(app, a))).toBe(0);
      expect(await inOrg(app, a.orgId, () => countOf(app, a))).toBe(1);
    } finally {
      await db.tenant(a.orgId, ({ query }) => query('DELETE FROM agent_discoveries WHERE agent_id = $1', [a.agentId]));
    }
  });

  it('goes with its agent', async () => {
    await inOrg(app, a.orgId, async () => {
      await fill(app, a, 0, 3);
      expect(await countOf(app, a)).toBe(3);
      await app.query('DELETE FROM agents WHERE id = $1', [a.agentId]);
      expect(await countOf(app, a)).toBe(0);
    });
  });

  it('dozor_app inserts, reads and deletes, never updates', async () => {
    await inOrg(app, a.orgId, async () => {
      await one(app, a, 'redis', '10.0.0.8', 6379);
      expect(await stateOf(() => app.query("UPDATE agent_discoveries SET host = 'other' WHERE agent_id = $1", [a.agentId]))).toBe('42501');
    });
  });
});

describe('the discovery times on agents', () => {
  it('are both set or both empty', async () => {
    const set = (sql: string): Promise<string | null> =>
      inOrg(app, a.orgId, () => stateOf(() => app.query(`UPDATE agents SET ${sql} WHERE id = $1`, [a.agentId])));
    expect(await set('discovered_at = now(), discovery_connected_at = now()')).toBeNull();
    expect(await set('discovered_at = NULL, discovery_connected_at = NULL')).toBeNull();
    expect(await set('discovered_at = now(), discovery_connected_at = NULL')).toBe('23514');
    expect(await set('discovered_at = NULL, discovery_connected_at = now()')).toBe('23514');
  });
});
