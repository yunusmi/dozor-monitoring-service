// Usage (from packages/openapi):
//   node --experimental-strip-types src/write/cli.ts --audience public --out <file>   write the document
//   node --experimental-strip-types src/write/cli.ts --fingerprints --out <file>      write src/fingerprints/index.ts
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { argv, exit, stderr, stdout } from 'node:process';
import { fingerprintSource, parseAudience, writeDocument } from './index.ts';

function main(args: readonly string[]): void {
  const value = (flag: string): string | undefined => {
    const i = args.indexOf(flag);
    return i === -1 ? undefined : args[i + 1];
  };
  const out = value('--out');
  if (out === undefined) throw new Error('--out <file> is required');
  if (args.includes('--fingerprints')) {
    const target = resolve(out);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, fingerprintSource(), 'utf8');
    stdout.write(`${target}\n`);
    return;
  }
  stdout.write(`${writeDocument(parseAudience(value('--audience')), out)}\n`);
}

try {
  main(argv.slice(2));
} catch (e) {
  stderr.write(`${e instanceof Error ? e.message : 'failed'}\n`);
  exit(1);
}
