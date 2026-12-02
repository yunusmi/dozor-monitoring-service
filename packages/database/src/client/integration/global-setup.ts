import { cliOk, DATABASES, diskProblem, tempBytes, TEMP_BYTES_LIMIT, withClient } from './support.ts';

const WATCH_EVERY_MS = 5_000;
let watch: NodeJS.Timeout | undefined;
const startTemp = new Map<string, number>();

/** What the run wrote to temporary files of the server so far, per slot, or the first slot over the limit. */
async function tempProblem(): Promise<string | null> {
  for (const database of DATABASES) {
    const written = (await tempBytes(database)) - (startTemp.get(database) ?? 0);
    if (written > TEMP_BYTES_LIMIT) return `the run wrote ${Math.round(written / 1024 ** 2)} MB of temporary files in ${database}`;
  }
  return null;
}

/** Both slots are reachable, then empty and freshly migrated, and there is room. Any problem ends the run red. */
export async function setup(): Promise<void> {
  const disk = diskProblem();
  if (disk !== null) throw new Error(`Not started: ${disk}`);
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
    startTemp.set(database, await tempBytes(database));
  }
  // During the run: a test that writes without end, or a full disk, stops the whole run (the test files run in this process).
  watch = setInterval(() => {
    void tempProblem()
      .then((temp) => temp ?? diskProblem())
      .then((problem) => {
        if (problem === null) return;
        process.stderr.write(`\nDatabase tests stopped: ${problem}.\n`);
        process.exit(1);
      }, () => undefined);
  }, WATCH_EVERY_MS);
  watch.unref();
}

export async function teardown(): Promise<void> {
  clearInterval(watch);
  const problem = (await tempProblem()) ?? diskProblem();
  if (problem !== null) throw new Error(`After the run: ${problem}`);
}
