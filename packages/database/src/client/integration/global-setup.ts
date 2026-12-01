import { cliOk, DATABASES, withClient } from './support.ts';

/** Both slots are reachable, then empty and freshly migrated. Any problem ends the run red. */
export async function setup(): Promise<void> {
  for (const database of DATABASES) {
    try {
      await withClient('dozor_owner', (client) => client.query('SELECT 1'), database);
    } catch (error) {
      const code: unknown = typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined;
      throw new Error(
        `The dev stand with the slot database ${database} is needed and not reachable (${String(code)}). See packages/database/README.md.`,
      );
    }
    cliOk(database, 'db:migrate:undo:all');
    // A broken earlier run must not be blamed on the migrations.
    const left = await withClient(
      'dozor_owner',
      async (client) =>
        (await client.query<{ name: string }>(
          `SELECT relname AS name FROM pg_class c WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p', 'v', 'm', 'S')
             AND relname NOT IN ('SequelizeMeta') AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')`,
        )).rows.map((row) => row.name),
      database,
    );
    if (left.length > 0) throw new Error(`The slot database ${database} is not empty after undoing all migrations: ${left.join(', ')}`);
    cliOk(database, 'db:migrate');
  }
}
