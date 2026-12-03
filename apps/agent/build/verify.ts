// Checks a downloaded release: the sha256 file and the detached signature against a public key.
//   node --experimental-strip-types apps/agent/build/verify.ts dozor-agent-1.2.3.cjs --pubkey dozor-release.pub.pem
// Reads <file>.sha256 and <file>.sig next to the file. Exit code 0: genuine; 1: failed; 2: wrong usage.
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { verifyArtifact, type VerifyResult } from './sign.ts';

export function run(argv: readonly string[], out: (line: string) => void): number {
  const keyAt = argv.indexOf('--pubkey');
  const keyFile = keyAt >= 0 ? argv[keyAt + 1] : undefined;
  const file = argv.find((arg, at) => !arg.startsWith('--') && at !== keyAt + 1);
  if (file === undefined || keyFile === undefined) {
    out('usage: verify.ts <dozor-agent-X.Y.Z.cjs> --pubkey <public key PEM>');
    return 2;
  }
  let result: VerifyResult;
  try {
    result = verifyArtifact({
      data: readFileSync(file),
      name: basename(file),
      sha256Text: readFileSync(`${file}.sha256`, 'utf8'),
      signatureText: readFileSync(`${file}.sig`, 'utf8'),
      publicKeyPem: readFileSync(keyFile, 'utf8'),
    });
  } catch {
    out('FAILED: a file cannot be read (the file, .sha256, .sig or the public key)');
    return 1;
  }
  out(result.ok ? `OK: ${basename(file)} matches its sha256 and the signature` : `FAILED: ${result.reason}`);
  return result.ok ? 0 : 1;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = run(process.argv.slice(2), (line) => process.stdout.write(`${line}\n`));
}
