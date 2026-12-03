// Packs the built agent (apps/agent/dist/agent.cjs by default) into a release: dozor-agent-<version>.cjs, .sha256 and a detached .sig.
//   node --experimental-strip-types apps/agent/build/package.ts --version 1.2.3 [--input <bundle>] [--out release]
// The private key (PKCS#8 PEM, Ed25519) is read from the file named by DOZOR_SIGNING_KEY_FILE; without it nothing is written.
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sha256Line, signBytes } from './sign.ts';

const SHEBANG = '#!/usr/bin/env node\n';
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export interface PackageInput {
  readonly bundle: Uint8Array;
  readonly version: string;
  readonly privateKeyPem: string;
}

export interface Release {
  readonly name: string;
  readonly artifact: Buffer;
  readonly sha256: string;
  readonly signature: string;
}

export function buildRelease(input: PackageInput): Release {
  if (!VERSION.test(input.version)) throw new Error('--version must look like 1.2.3');
  const text = Buffer.from(input.bundle);
  // the file runs as `./dozor-agent-1.2.3.cjs` on Linux
  const artifact = text.subarray(0, 2).toString('latin1') === '#!' ? text : Buffer.concat([Buffer.from(SHEBANG), text]);
  const name = `dozor-agent-${input.version}.cjs`;
  return { name, artifact, sha256: sha256Line(artifact, name), signature: signBytes(artifact, input.privateKeyPem) };
}

function option(argv: readonly string[], name: string): string | undefined {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : undefined;
}

export function run(argv: readonly string[], env: Record<string, string | undefined>, out: (line: string) => void): number {
  const version = option(argv, '--version');
  const keyFile = env.DOZOR_SIGNING_KEY_FILE;
  if (version === undefined || keyFile === undefined || keyFile === '') {
    out('usage: DOZOR_SIGNING_KEY_FILE=<ed25519 private key PEM> package.ts --version X.Y.Z [--input <bundle>] [--out release]');
    return 2;
  }
  const release = buildRelease({
    bundle: readFileSync(resolve(option(argv, '--input') ?? join(import.meta.dirname, '..', 'dist', 'agent.cjs'))),
    version,
    privateKeyPem: readFileSync(keyFile, 'utf8'),
  });
  const dir = resolve(option(argv, '--out') ?? 'release');
  mkdirSync(dir, { recursive: true });
  const target = join(dir, release.name);
  writeFileSync(target, release.artifact);
  chmodSync(target, 0o755);
  writeFileSync(`${target}.sha256`, release.sha256);
  writeFileSync(`${target}.sig`, release.signature);
  out(`${basename(target)}, ${basename(target)}.sha256, ${basename(target)}.sig written to ${dir}`);
  return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = run(process.argv.slice(2), process.env, (line) => process.stdout.write(`${line}\n`));
}
