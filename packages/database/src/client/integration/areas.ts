import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { type Area, mergeAreas, mergeRecorded } from '../area.ts';

export const PACKAGE = path.resolve(import.meta.dirname, '..', '..', '..');
const MODELS = path.join(PACKAGE, 'src', 'models');

/** Every directory of src/models is an area with an `area.ts`: a directory without one is an error, not an area nobody tests. */
async function loadAreas(): Promise<{ name: string; area: Area }[]> {
  const found: { name: string; area: Area }[] = [];
  for (const entry of readdirSync(MODELS, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const module = (await import(/* @vite-ignore */ `../../models/${entry.name}/area.ts`)) as { area: Area };
    found.push({ name: entry.name, area: module.area });
  }
  // core first: the rows of the other areas refer to its rows.
  return found.sort((x, y) => Number(y.name === 'core') - Number(x.name === 'core') || x.name.localeCompare(y.name));
}

export const AREAS: readonly { name: string; area: Area }[] = await loadAreas();
const all = AREAS.map(({ area }) => area);
export const ACCESS = mergeAreas(all);
export const RECORDED = mergeRecorded(all);
export const COLUMN_VALUES: Readonly<Record<string, readonly string[]>> = Object.fromEntries(all.flatMap((area) => Object.entries(area.columnValues)));
export const FILLED_BY_DATABASE: readonly string[] = all.flatMap((area) => area.filledByDatabase);

export interface MigrationFile {
  up: (queryInterface: unknown) => Promise<void>;
  down: (queryInterface: unknown) => Promise<void>;
  steps: { up: unknown[]; down: unknown[] };
  name: string;
}
const load = createRequire(import.meta.url);
export const migrationFiles = (): string[] => readdirSync(path.join(PACKAGE, 'migrations')).sort();
export const loadMigration = (file: string): MigrationFile => load(path.join(PACKAGE, 'migrations', file)) as MigrationFile;

const text = (steps: unknown[]): string[] => steps.map((step) => (typeof step === 'string' ? step : String(step)));
/**
 * SHA-256 of the steps of a migration: text steps as the helpers produced them, function steps by their own source only (a helper they call
 * is not covered).
 */
export function migrationHash(file: string): string {
  const { up, down } = loadMigration(file).steps;
  return createHash('sha256').update(JSON.stringify([text(up), text(down)]).replaceAll('\\r\\n', '\\n')).digest('hex');
}
