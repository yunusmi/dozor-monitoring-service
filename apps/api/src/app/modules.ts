// Modules of the API are found by directory, there is no shared registry: `src/modules/<name>/module.ts` exports `apiModule`. Adding a
// module touches only its own directory (parallel tasks get disjoint `owns`). A directory without module.ts, a wrong export or a name
// that differs from the directory fails the start: nothing is skipped silently.
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { InjectionToken, Type } from '@nestjs/common';

export interface ApiModuleDefinition {
  /** Equal to the directory name. */
  readonly name: string;
  /** The Nest module: controllers with @Route handlers, its providers. Controllers sit in this module or in modules it imports. */
  readonly module: Type<unknown>;
  /** Tokens of Authenticator providers the module EXPORTS (T-030 session and bearer, T-031 API tokens, ...). */
  readonly authenticators?: readonly InjectionToken[];
}

export class ModuleDiscoveryError extends Error {
  override readonly name = 'ModuleDiscoveryError';
}

const NAME = /^[a-z][a-z0-9-]{0,39}$/;
export const MODULE_FILE = 'module.ts';

function isDefinition(value: unknown): value is ApiModuleDefinition {
  if (typeof value !== 'object' || value === null) return false;
  const name: unknown = Reflect.get(value, 'name');
  const module: unknown = Reflect.get(value, 'module');
  const authenticators: unknown = Reflect.get(value, 'authenticators');
  return typeof name === 'string' && typeof module === 'function' && (authenticators === undefined || Array.isArray(authenticators));
}

export interface DiscoveryOptions {
  /** A missing directory is no modules instead of a failed start. Only while the API has no module at all (until T-030). */
  readonly allowMissing?: boolean;
}

/** Every module under `dir`, sorted by name. Dot-files (.gitkeep, .DS_Store) are ignored; a missing `dir` fails unless allowed. */
export async function discoverModules(dir: string, options: DiscoveryOptions = {}): Promise<ApiModuleDefinition[]> {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch (error) {
    if (Reflect.get(error as object, 'code') === 'ENOENT' && options.allowMissing === true) return [];
    if (Reflect.get(error as object, 'code') === 'ENOENT') throw new ModuleDiscoveryError('the modules directory does not exist');
    throw error;
  }
  const found: ApiModuleDefinition[] = [];
  for (const entry of entries.sort()) {
    if (entry.startsWith('.')) continue;
    const path = join(dir, entry);
    if (!statSync(path).isDirectory()) throw new ModuleDiscoveryError(`modules/${entry}: only directories belong here`);
    if (!NAME.test(entry)) throw new ModuleDiscoveryError(`modules/${entry}: a module name is lower-case letters, digits and -`);
    const file = join(path, MODULE_FILE);
    try {
      statSync(file);
    } catch {
      throw new ModuleDiscoveryError(`modules/${entry} has no ${MODULE_FILE}`);
    }
    const loaded = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
    const definition = loaded['apiModule'];
    if (!isDefinition(definition)) throw new ModuleDiscoveryError(`modules/${entry}/${MODULE_FILE} does not export apiModule`);
    if (definition.name !== entry) throw new ModuleDiscoveryError(`modules/${entry}: apiModule.name is ${definition.name}`);
    found.push(definition);
  }
  return found;
}
