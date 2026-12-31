// Production bundle of the API (esbuild, cjs). A bundle has no src tree, so `discoverModules` (src/app/modules.ts) cannot read
// src/modules/*/module.ts from disk. The build lists the module directories itself and swaps modules.ts for a generated module that
// imports every module.ts statically; the foundation (bootstrap.ts, main.ts) is not touched. The build FAILS when a module directory has
// no module.ts, and verifyBundle fails when a module of the directory did not get into the bundle.
import { existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const NAMESPACE = 'dozor-modules';
const NAME = /^[a-z][a-z0-9-]{0,39}$/;

const slashes = (path) => path.split(String.fromCharCode(92)).join('/');

export const EXTERNAL = [
  '@node-rs/argon2', '@node-rs/argon2-*', 'pg-native', 'bufferutil', 'utf-8-validate', '@nestjs/microservices', '@nestjs/platform-socket.io',
  'class-validator', 'class-transformer', 'mysql2', 'mariadb', 'sqlite3', 'tedious', 'oracledb', 'snowflake-sdk', 'ibm_db',
];

/** Names of the module directories (same rules as discoverModules: dot-files skipped, only directories with module.ts). */
export function listModules(modulesDir) {
  if (!existsSync(modulesDir)) return [];
  const names = [];
  for (const entry of readdirSync(modulesDir).sort()) {
    if (entry.startsWith('.')) continue;
    const dir = join(modulesDir, entry);
    if (!statSync(dir).isDirectory()) throw new Error(`modules/${entry}: only directories belong here`);
    if (!NAME.test(entry)) throw new Error(`modules/${entry}: a module name is lower-case letters, digits and -`);
    if (!existsSync(join(dir, 'module.ts'))) throw new Error(`modules/${entry} has no module.ts`);
    names.push(entry);
  }
  return names;
}

// The stand-in of modules.ts: same exports, the list is static. Checks are those of discoverModules.
function generated(names, modulesDir, realModules) {
  const q = (value) => JSON.stringify(slashes(value));
  return [
    `import { ModuleDiscoveryError, MODULE_FILE } from ${q(realModules)};`,
    ...names.map((name, i) => `import * as m${i} from ${q(join(modulesDir, name, 'module.ts'))};`),
    `export { ModuleDiscoveryError, MODULE_FILE };`,
    `const bundled = [${names.map((name, i) => `[${JSON.stringify(name)}, m${i}]`).join(', ')}];`,
    `export async function discoverModules() {`,
    `  return bundled.map(([name, loaded]) => {`,
    `    const d = loaded.apiModule;`,
    `    if (typeof d !== 'object' || d === null || typeof d.name !== 'string' || typeof d.module !== 'function' ||`,
    `        (d.authenticators !== undefined && !Array.isArray(d.authenticators))) {`,
    `      throw new ModuleDiscoveryError('modules/' + name + '/' + MODULE_FILE + ' does not export apiModule');`,
    `    }`,
    `    if (d.name !== name) throw new ModuleDiscoveryError('modules/' + name + ': apiModule.name is ' + d.name);`,
    `    return d;`,
    `  });`,
    `}`,
  ].join('\n');
}

/** Key of the generated stand-in of modules.ts among the inputs of the metafile. */
export const GENERATED_INPUT = `${NAMESPACE}:modules.ts`;

/**
 * Throws when the generated modules.ts is not among the inputs of the bundle (the plugin did not match, the bundle would fall back to the
 * real modules.ts and find nothing), or when a module of `modulesDir` is not (exact path, metafile of esbuild).
 */
export function verifyBundle(metafile, modulesDir, names = listModules(modulesDir)) {
  const keys = Object.keys(metafile.inputs);
  if (!keys.includes(GENERATED_INPUT)) throw new Error('the generated module list is not in the bundle (the modules.ts plugin did not match)');
  const inputs = new Set(keys.filter((key) => key !== GENERATED_INPUT).map((key) => slashes(resolve(key))));
  const missing = names.filter((name) => !inputs.has(slashes(resolve(modulesDir, name, 'module.ts'))));
  if (missing.length > 0) throw new Error(`not in the bundle: modules/${missing.join(', modules/')}`);
}

export async function buildBundle(options = {}) {
  const modulesDir = resolve(options.modulesDir ?? join(root, 'src', 'modules'));
  const outfile = resolve(options.outfile ?? join(root, 'dist', 'main.cjs'));
  const logLevel = options.logLevel ?? 'warning';
  const names = listModules(modulesDir);
  const realModules = join(root, 'src', 'app', 'modules.ts');
  const plugin = {
    name: 'bundled-modules',
    setup(b) {
      b.onResolve({ filter: /modules\.ts$/ }, (args) => {
        if (args.namespace === NAMESPACE || args.kind === 'entry-point') return undefined;
        if (resolve(args.resolveDir, args.path) !== realModules) return undefined;
        return { path: 'modules.ts', namespace: NAMESPACE };
      });
      b.onLoad({ filter: /.*/, namespace: NAMESPACE }, () => ({ contents: generated(names, modulesDir, realModules), loader: 'ts', resolveDir: root }));
    },
  };
  const result = await build({
    entryPoints: [options.entry ?? join(root, 'src', 'main.ts')],
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    sourcemap: true,
    outfile,
    external: EXTERNAL,
    // main.ts reads import.meta.dirname to find src/modules; a cjs bundle has none. The value is unused: the generated list ignores it.
    // import.meta.url (dead branch of @nestjs/common's loader) is the file of the bundle, as in any cjs file.
    define: { 'import.meta.dirname': '"/bundled"', 'import.meta.url': '__bundleUrl' },
    banner: { js: "const __bundleUrl = require('node:url').pathToFileURL(__filename).href;" },
    plugins: [plugin],
    metafile: true,
    logLevel,
  });
  verifyBundle(result.metafile, modulesDir, names);
  return { modules: names, outfile, warnings: result.warnings.length };
}

// The same API image supplies the audited registry command for a private server shell. Separate entry point:
// HTTP requests can never issue credentials, and the CLI never starts a listener.
export async function buildOperatorCli(outfile = join(root, 'dist', 'operator.cjs')) {
  await build({
    entryPoints: [join(root, 'src', 'modules', 'admin', 'cli', 'main.ts')],
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    outfile,
    external: EXTERNAL,
    define: { 'import.meta.dirname': '"/bundled"', 'import.meta.url': '__bundleUrl' },
    banner: { js: "const __bundleUrl = require('node:url').pathToFileURL(__filename).href;" },
    logLevel: 'error',
    logOverride: { 'empty-import-meta': 'error' },
  });
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const flag = (name) => {
    const at = process.argv.indexOf(name);
    return at === -1 ? undefined : process.argv[at + 1];
  };
  const outfile = flag('--outfile');
  const modulesDir = flag('--modules-dir');
  const bundle = buildBundle({ modulesDir, outfile });
  // Custom paths are for module-discovery fixtures. A normal release always includes both binaries.
  Promise.all([bundle, outfile === undefined && modulesDir === undefined ? buildOperatorCli() : undefined]).then(
    ([{ modules }]) => console.log(`bundle: ${modules.length} module(s) ${modules.join(' ')}`),
    (error) => {
      console.error(error instanceof Error ? error.message : error);
      process.exit(1);
    },
  );
}
