// The refusal path of migration 0003-02-deploy-note-unique (T-154, T-193): repeated deploy notes are counted and left alone, and the refusal
// takes the FORCE ROW LEVEL SECURITY toggle of the helper back with it. Runs on the first slot; leaves it migrated and without data.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { uuidv7 } from '../uuid.ts';
import {
  type App,
  appDatabase,
  cli,
  cliOk,
  type Company,
  createCompany,
  MAIN,
  migrationFiles,
  undoAll,
  withClient,
} from './support.ts';

const FILE = '0003-02-deploy-note-unique.cjs';
const INDEX = 'incident_events_deploy_note_key';
vi.setConfig({ testTimeout: 600_000, hookTimeout: 900_000 });

let db: App | undefined;
const conn = (): App => {
  if (db === undefined) throw new Error('the database is not open');
  return db;
};
let company: Company;
let incidentId: string;

const owner = <T>(fn: (rows: <R extends object>(sql: string, values?: unknown[]) => Promise<R[]>) => Promise<T>): Promise<T> =>
  withClient('dozor_owner', (client) => fn(async (sql, values) => (await client.query(sql, values)).rows as never), MAIN);
const indexCount = (): Promise<number> =>
  owner(async (rows) => (await rows<{ n: number }>(`SELECT count(*)::int AS n FROM pg_indexes WHERE schemaname = 'public' AND indexname = '${INDEX}'`))[0]?.n ?? -1);
const forced = (): Promise<boolean | undefined> =>
  owner(async (rows) => (await rows<{ f: boolean }>(`SELECT relforcerowsecurity AS f FROM pg_class WHERE oid = 'public.incident_events'::regclass`))[0]?.f);
// The owner is under FORCE ROW LEVEL SECURITY and sees no rows without a company: the rows are read as the company.
const deployNotes = async (deployId: string): Promise<string[]> =>
  (await conn().tenant(company.orgId, ({ query }) => query(`SELECT id FROM incident_events WHERE type = 'note' AND data->>'deployId' = $1 ORDER BY id`, [deployId]))).map((r) =>
    String(r['id']),
  );
const eventCount = async (): Promise<number> =>
  Number((await conn().tenant(company.orgId, ({ query }) => query('SELECT count(*)::int AS n FROM incident_events')))[0]?.['n']);
/** Takes migrations back one at a time until 0003-02 is gone, whatever comes after it. */
const undoDown = async (): Promise<void> => {
  for (let step = 0; step <= migrationFiles().length; step += 1) {
    const applied = await owner(async (rows) => (await rows<{ n: number }>(`SELECT count(*)::int AS n FROM "SequelizeMeta" WHERE name = '${FILE}'`))[0]?.n);
    if (applied === 0) return;
    cliOk(MAIN, 'db:migrate:undo');
  }
  throw new Error(`${FILE} could not be taken back`);
};
const addNote = async (deployId: string): Promise<string> => {
  const id = uuidv7();
  await conn().tenant(company.orgId, ({ query }) =>
    query(`INSERT INTO incident_events (org_id, id, incident_id, type, actor_id, data) VALUES ($1, $2, $3, 'note', NULL, $4)`, [
      company.orgId,
      id,
      incidentId,
      JSON.stringify({ deployId, text: 'Possibly caused by this deploy' }),
    ]),
  );
  return id;
};

beforeAll(async () => {
  undoAll(MAIN);
  cliOk(MAIN, 'db:migrate');
  db = appDatabase({}, MAIN);
  company = await createCompany(db);
  const [incident] = await conn().tenant(company.orgId, ({ query }) => query('SELECT id FROM incidents WHERE number = 1'));
  incidentId = String(incident?.['id']);
});
afterAll(async () => {
  try {
    await db?.close();
  } finally {
    undoAll(MAIN);
    cliOk(MAIN, 'db:migrate');
  }
});

describe('0003-02-deploy-note-unique over repeated deploy notes', () => {
  it('refuses with the count and changes nothing, then runs when the repeat is gone', async () => {
    const deployId = `deploy-${uuidv7()}`;
    const other = `deploy-${uuidv7()}`;
    await undoDown();
    expect(await indexCount()).toBe(0);

    const first = await addNote(deployId);
    const second = await addNote(deployId);
    // One note of another deploy and a note of a person (no deployId) are not repeats.
    const single = await addNote(other);
    await conn().tenant(company.orgId, ({ query }) =>
      query(`INSERT INTO incident_events (org_id, id, incident_id, type, actor_id, data) VALUES ($1, $2, $3, 'note', NULL, $4)`, [
        company.orgId,
        uuidv7(),
        incidentId,
        JSON.stringify({ text: 'written by a person' }),
      ]),
    );
    const before = await eventCount();

    expect(await forced()).toBe(true);
    const refused = cli(MAIN, 'db:migrate');
    expect(refused.status).not.toBe(0);
    expect(refused.output).toMatch(/1 incident\(s\) have more than one note for the same deploy/);
    expect(refused.output).toContain('does not delete incident events');

    expect(await indexCount()).toBe(0);
    expect(await forced()).toBe(true);
    expect(await deployNotes(deployId)).toEqual([first, second].sort());
    expect(await deployNotes(other)).toEqual([single]);
    expect(await eventCount()).toBe(before);
    expect(await owner(async (rows) => (await rows<{ n: number }>(`SELECT count(*)::int AS n FROM "SequelizeMeta" WHERE name = '${FILE}'`))[0]?.n)).toBe(0);

    // The owner decides: here the later note goes. The helper lifts FORCE for the delete, as a migration would.
    await withClient(
      'dozor_owner',
      async (client) => {
        await client.query('BEGIN');
        try {
          await client.query('ALTER TABLE public.incident_events NO FORCE ROW LEVEL SECURITY');
          await client.query('DELETE FROM public.incident_events WHERE org_id = $1 AND id = $2', [company.orgId, [first, second].sort()[1]]);
          await client.query('ALTER TABLE public.incident_events FORCE ROW LEVEL SECURITY');
          await client.query('COMMIT');
        } catch (error) {
          await client.query('ROLLBACK');
          throw error;
        }
      },
      MAIN,
    );
    expect(await deployNotes(deployId)).toEqual([[first, second].sort()[0]]);
    expect(await forced()).toBe(true);

    cliOk(MAIN, 'db:migrate');
    expect(await indexCount()).toBe(1);
    expect(await forced()).toBe(true);
    // The index does its work now: a second note for the deploy fails.
    await expect(addNote(deployId)).rejects.toThrow(/incident_events_deploy_note_key|23505/);
  });
});
