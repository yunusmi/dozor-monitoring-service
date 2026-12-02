// Prints what `recorded` and `migrations` of an area have to hold, from a migrated slot database:
//   node --experimental-strip-types config/record.mjs dozor_t022 '^(outbox|incident)'    (tables, functions and views whose name matches)
// The output is copied into the area by hand AFTER reading the difference: a recorded expression nobody looked at protects nothing.
import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import pg from 'pg';
import { normaliseTimescale, readCatalog, sourceHash } from '../src/client/catalog.ts';

const [database = '', filter = '.'] = process.argv.slice(2);
if (!/^dozor_t\d{1,4}[a-z]?$/.test(database)) throw new Error('usage: node --experimental-strip-types config/record.mjs dozor_t<number> [regular expression]');
const wanted = new RegExp(filter);

// Development password of infra/dev/README.md, the local stand only.
const client = new pg.Client({
  host: '127.0.0.1',
  port: 54329,
  user: 'dozor_owner',
  password: 'dev-only-owner',
  database,
  ssl: false,
  connectionTimeoutMillis: 15_000,
  statement_timeout: 60_000,
  query_timeout: 70_000,
});
await client.connect();
const catalog = await readCatalog(client);
await client.end();

const load = createRequire(import.meta.url);
const dir = path.resolve(import.meta.dirname, '..', 'migrations');
const text = (steps) => steps.map((step) => (typeof step === 'string' ? step : String(step)));
// The same as migrationHash of src/client/integration/areas.ts: function steps by their own source only, a helper they call is not covered.
const migrations = readdirSync(dir).map((file) => {
  const { up, down } = load(path.join(dir, file)).steps;
  return [file, createHash('sha256').update(JSON.stringify([text(up), text(down)]).replaceAll('\\r\\n', '\\n')).digest('hex')];
});
const pick = (rows, name, value) => Object.fromEntries(rows.filter((row) => wanted.test(name(row).replace('public.', ''))).map((row) => [name(row), value(row)]));
const recorded = {
  policies: pick(catalog.policies, (p) => `${p.table}.${p.name}`, (p) => ({ using: p.using, check: p.check })),
  functions: pick(catalog.functions.filter((f) => f.schema === 'public'), (f) => f.signature, (f) => sourceHash(f.source)),
  triggers: pick(catalog.triggers, (t) => t.name, (t) => normaliseTimescale(t.definition)),
  views: pick(catalog.views, (v) => v.name, (v) => normaliseTimescale(v.definition)),
};
process.stdout.write(`${JSON.stringify({ recorded, migrations: Object.fromEntries(migrations) }, null, 2)}\n`);
